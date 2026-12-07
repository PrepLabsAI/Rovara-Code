// The company's "Recognise people by their work email" setting (identity linking design 1207, section 8; PR C2): ONE row in the State table, `ORG#<company>#SETTINGS` / `IDENTITY`,
// `{ entityType, orgId, autoLinkByEmail, revision, changedBy, changedAt, lastRequestId }`. NO ROW MEANS ON (`DEFAULT_AUTO_LINK_BY_EMAIL`), at revision 0. The ONE writer is `saveIdentityLinkingSetting`;
// the ONE reader is `readIdentityLinkingSetting` (the route shows it, and the email-linking step will ask it, PR C3). Nothing here links anybody.
//
// A row that is there but does not read (another company's, a wrong type, a revision that is not a whole number from 1, a switch that is not true or false) is NEVER "on": the reader throws, so a caller that
// links people by email refuses to link (fail closed) and the route says it could not read the setting.
//
// A save names the revision the person opened (0: none saved). A different stored revision is `CHANGE_STALE` and nothing is written. The request id the stored row last applied is a replay (the current answer,
// nothing written twice). The same value as stored writes nothing and audits nothing: only a change is an event. The change and its audit event (`company.identity_linking_set`: who, their role, from, to, the
// revisions) commit in one transaction; a refused audit step means no change.
import {
  agentXError, change, identityLinkingSettingKey, when,
  type AuditSink, type DocumentStore, type OrgId, type TransactItem,
} from "@agentx/contracts";
import { DEFAULT_AUTO_LINK_BY_EMAIL, IDENTITY_LINKING_SETTING_WORDS, type IdentityLinkingSettingSaveRequest } from "@preplabsai/rovara-code-api";

/** The row's entity type (a literal here, where the company inventory scan reads it). */
export const IDENTITY_LINKING_SETTING_ENTITY = "IDENTITY_LINKING_SETTING";
export const IDENTITY_LINKING_SETTING_UNREADABLE = "the company's identity linking setting could not be read";

/** The setting as stored: the default (on) at revision 0 while there is no row. `requestId` is the one the stored row last applied. */
export interface StoredIdentityLinkingSetting { autoLinkByEmail: boolean; revision: number; changedBy?: string; changedAt?: string; requestId?: string }

/** The row as read: absent is the default (on, revision 0); a row that does not read throws. */
function settingOf(row: Record<string, unknown> | undefined, orgId: OrgId): StoredIdentityLinkingSetting {
  if (row === undefined) return { autoLinkByEmail: DEFAULT_AUTO_LINK_BY_EMAIL, revision: 0 };
  const revision = row["revision"], on = row["autoLinkByEmail"];
  if (row["entityType"] !== IDENTITY_LINKING_SETTING_ENTITY || row["orgId"] !== orgId || typeof on !== "boolean" || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) {
    throw agentXError("CONFIG_INVALID", IDENTITY_LINKING_SETTING_UNREADABLE);
  }
  return {
    autoLinkByEmail: on, revision,
    ...(typeof row["changedBy"] === "string" ? { changedBy: row["changedBy"] } : {}), ...(typeof row["changedAt"] === "string" ? { changedAt: row["changedAt"] } : {}),
    ...(typeof row["lastRequestId"] === "string" ? { requestId: row["lastRequestId"] } : {}),
  };
}

/** The company's setting: on at revision 0 when it never saved; a throw (`CONFIG_INVALID`) for a stored row that does not read. */
export async function readIdentityLinkingSetting(store: Pick<DocumentStore, "get">, orgId: OrgId): Promise<StoredIdentityLinkingSetting> {
  return settingOf(await store.get(identityLinkingSettingKey(orgId)), orgId);
}

export interface SaveIdentityLinkingSettingDeps { store: DocumentStore; now(): number; audit: AuditSink }
export interface SaveIdentityLinkingSettingInput {
  orgId: OrgId;
  /** The person who changes it (their person id). */
  by: string;
  /** Why they may: the role the dev routes read for this request ("company-owner" or "company-admin"). Recorded in the audit event. */
  basis: string;
  request: IdentityLinkingSettingSaveRequest;
}

/** A person's save. `CHANGE_STALE` for a save made from another revision (nothing written); the caller has proved who may change it. Answers the setting as it is now. */
export async function saveIdentityLinkingSetting(deps: SaveIdentityLinkingSettingDeps, input: SaveIdentityLinkingSettingInput): Promise<StoredIdentityLinkingSetting> {
  const { request, orgId } = input;
  const key = identityLinkingSettingKey(orgId);
  const current = settingOf(await deps.store.get(key), orgId);
  if (current.requestId === request.requestId) return current;
  if (current.revision !== request.expectedRevision) throw agentXError("CHANGE_STALE", IDENTITY_LINKING_SETTING_WORDS.stale);
  if (current.autoLinkByEmail === request.autoLinkByEmail) return current;
  const revision = current.revision + 1;
  const at = new Date(deps.now()).toISOString();
  const fields = { entityType: IDENTITY_LINKING_SETTING_ENTITY, orgId, autoLinkByEmail: request.autoLinkByEmail, revision, changedBy: input.by, changedAt: at, lastRequestId: request.requestId } as const;
  const items: TransactItem[] = [
    current.revision === 0
      ? { kind: "put", item: { ...key, ...fields }, condition: when.absent() }
      : { kind: "update", key, ops: Object.entries(fields).map(([name, value]) => change.set([name], value as never)), condition: when.eq("revision", current.revision) },
    ...deps.audit.stage({
      eventId: `company.identity_linking_set:${orgId}:${request.requestId}`, companyId: orgId, at, actor: { type: "person", id: input.by }, action: "company.identity_linking_set",
      subject: { type: "company", id: orgId },
      details: { basis: input.basis, outcome: "applied", requestId: request.requestId, setting: "autoLinkByEmail", from: current.autoLinkByEmail, to: request.autoLinkByEmail, revision, previousRevision: current.revision },
    }),
  ];
  const written = await deps.store.transact(items);
  if (!written.applied) {
    // Only the row's own step (index 0) losing is a stale save; the audit step failing is a fault, never told as "someone changed it".
    if (written.failed.includes(0)) throw agentXError("CHANGE_STALE", IDENTITY_LINKING_SETTING_WORDS.stale);
    throw agentXError("RUNTIME_UNAVAILABLE", IDENTITY_LINKING_SETTING_WORDS.unavailable);
  }
  return { autoLinkByEmail: request.autoLinkByEmail, revision, changedBy: input.by, changedAt: at, requestId: request.requestId };
}
