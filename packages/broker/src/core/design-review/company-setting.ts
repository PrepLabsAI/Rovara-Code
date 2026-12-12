// Design review stage: the company's own setting, and its ONE writer. A company owner or admin allows or forbids design review for the whole company, and may hold every project to a stricter lock (tier floor, no
// skipping, a cost ceiling). The record is the one `lock.ts` reads (`ORG#<company>` / `DESIGNREVIEW#LOCK`: `{ revision, lock, policy: { allowed }, updatedBy }`), so a hosted install and Code read the same row.
//
//   - NO ROW MEANS ALLOWED (owner 2026-12-11): design review is allowed until an admin forbids it. Forbidding it ends a review under way at its next step (`switched_off`); it never approves anything.
//   - A save names the revision the person opened (0: none saved). Another stored revision is `CHANGE_STALE` and nothing is written. The same value as stored writes nothing and audits nothing: only a change is an event.
//   - The change and its audit event (`company.design_review_set`: who, their role, what, from, to, the revisions) commit in one transaction; a refused audit step means no change.
//   - A lock that names an approver group is refused where there are no groups (`checkDesignReviewLockWrite`; Code has none).
//   - A row that is there but does not read (its lock, its policy or its revision) is NEVER replaced and never read as "no lock": the save is refused in fixed words.
// Who may call this is the route's (`core-host/design-review-company-routes.ts`: a live company owner or admin); nothing here checks a role.
import { agentXError, change, when, type AuditSink, type DocumentStore, type OrgId, type TransactItem } from "@agentx/contracts";
import { DESIGN_REVIEW_LOCK_SK, DesignReviewLockSchema, checkDesignReviewLockWrite, readDesignReviewCompany, type DesignReviewLock } from "./lock.js";

/** The words of the setting and the fixed refusals of its route. Nothing a caller sent is echoed. */
export const DESIGN_REVIEW_COMPANY_WORDS = {
  label: "Design review",
  help: "Before Rovara writes code for a large or high-risk task, it writes a design, fresh reviewers check it, and a person approves it. Allowed by default. Forbid it here to turn it off for every project.",
  notAllowed: "Only a company owner or admin can see or change whether design review is allowed.",
  invalid: "Send { \"action\": \"allow\", \"expectedRevision\": 0, \"allowed\": true or false } or { \"action\": \"save\", \"expectedRevision\": 0, \"lock\": { ... } }.",
  noApprovals: "Changes here apply at once. There is nothing to approve or cancel.",
  stale: "This changed since you opened it. Reload it and try again.",
  unreadable: "The company's design review setting is stored in a form Rovara can't read, so it was not changed. Ask your Rovara administrator to look at it.",
  unavailable: "Rovara couldn't read or save the design review setting just now. Nothing was changed. Try again in a moment.",
} as const;

/** The setting as the page reads it: allowed (true while never set), the lock, and the revision a save is made against. */
export interface DesignReviewCompanyView { allowed: boolean; lock: DesignReviewLock; revision: number; unreadable: boolean; updatedBy?: string }

const orgKey = (orgId: OrgId): { pk: string; sk: string } => ({ pk: `ORG#${orgId}`, sk: DESIGN_REVIEW_LOCK_SK });

/** What the company has now. A row that does not read says `unreadable` (and the lock is empty, never a guess). A read that fails throws. */
export async function readDesignReviewCompanyView(store: Pick<DocumentStore, "get">, orgId: OrgId): Promise<DesignReviewCompanyView> {
  const company = await readDesignReviewCompany(store, orgId, { allowedWhenAbsent: true });
  const unreadable = company.lock.kind === "unreadable" || company.policyUnreadable || company.revision === undefined;
  return {
    allowed: company.policy.allowed, lock: company.lock.kind === "lock" ? company.lock.lock : {}, revision: company.revision ?? 0, unreadable,
    ...(company.updatedBy === undefined ? {} : { updatedBy: company.updatedBy }),
  };
}

export type DesignReviewCompanyChange = { action: "allow"; expectedRevision: number; allowed: boolean } | { action: "save"; expectedRevision: number; lock: DesignReviewLock };

export interface SaveDesignReviewCompanyDeps { store: DocumentStore; now(): number; audit: AuditSink }
export interface SaveDesignReviewCompanyInput {
  orgId: OrgId;
  /** The person who changes it (their person id). */
  by: string;
  /** Why they may: the role the dev routes read for this request ("company-owner" or "company-admin"). Recorded in the audit event. */
  basis: string;
  /** Whether the install has groups (a lock may then name an approver group). Code has none. */
  groups?: boolean;
  change: DesignReviewCompanyChange;
}

/** The lock's fields that differ between two locks, by name only (never a value), for the audit event. */
const changedFields = (from: DesignReviewLock, to: DesignReviewLock): string[] => (["tierAtLeast", "allowSkip", "capCeilingUsd", "approverGroupId"] as const).filter((field) => from[field] !== to[field]);

/** The setting after the change and the audit facts that name it (by field, never by value), or undefined when it changes nothing. A lock Code refuses throws `CONFIG_INVALID`. */
function applyChange(current: DesignReviewCompanyView, request: DesignReviewCompanyChange, groups: boolean): { next: DesignReviewCompanyView; facts: Record<string, string | number | boolean | string[]> } | undefined {
  if (request.action === "allow") {
    return current.allowed === request.allowed ? undefined : { next: { ...current, allowed: request.allowed }, facts: { setting: "allowed", from: current.allowed, to: request.allowed } };
  }
  const lock = DesignReviewLockSchema.safeParse(request.lock);
  if (!lock.success) throw agentXError("CONFIG_INVALID", DESIGN_REVIEW_COMPANY_WORDS.invalid);
  const checked = checkDesignReviewLockWrite(lock.data, groups);
  if (!checked.ok) throw agentXError("CONFIG_INVALID", checked.message);
  const fields = changedFields(current.lock, lock.data);
  return fields.length === 0 ? undefined : { next: { ...current, lock: lock.data }, facts: { setting: "lock", changedFields: fields } };
}

/**
 * A company owner's or admin's change. `CHANGE_STALE` for a save made from another revision, `CONFIG_INVALID` for a lock Code refuses (a group where there are none), `CONFIG_INVALID` with the unreadable words for a stored row
 * that does not read (nothing is written over it). Answers the setting as it is after. The caller has proved who may change it.
 */
export async function saveDesignReviewCompany(deps: SaveDesignReviewCompanyDeps, input: SaveDesignReviewCompanyInput): Promise<DesignReviewCompanyView> {
  const { orgId, change: request } = input;
  const current = await readDesignReviewCompanyView(deps.store, orgId);
  if (current.unreadable) throw agentXError("CONFIG_INVALID", DESIGN_REVIEW_COMPANY_WORDS.unreadable);
  if (current.revision !== request.expectedRevision) throw agentXError("CHANGE_STALE", DESIGN_REVIEW_COMPANY_WORDS.stale);
  const applied = applyChange(current, request, input.groups === true);
  if (applied === undefined) return current;
  const { next, facts } = applied;
  const revision = current.revision + 1;
  const at = new Date(deps.now()).toISOString();
  const key = orgKey(orgId);
  // `lock` is always written whole (an empty lock locks nothing), so a row with a policy and no lock never exists after a save.
  const lock = Object.fromEntries(Object.entries(next.lock).filter(([, value]) => value !== undefined)) as Record<string, string | number | boolean>;
  const fields = { revision, lock, policy: { allowed: next.allowed }, updatedBy: input.by, updatedAt: at } as const;
  const items: TransactItem[] = [
    current.revision === 0
      ? { kind: "put", item: { ...key, ...fields }, condition: when.absent() }
      : { kind: "update", key, ops: Object.entries(fields).map(([name, value]) => change.set([name], value as never)), condition: when.eq("revision", current.revision) },
    ...deps.audit.stage({
      eventId: `company.design_review_set:${orgId}:${String(revision)}`, companyId: orgId, at, actor: { type: "person", id: input.by }, action: "company.design_review_set",
      subject: { type: "company", id: orgId }, details: { basis: input.basis, outcome: "applied", ...facts, revision, previousRevision: current.revision },
    }),
  ];
  const written = await deps.store.transact(items);
  if (!written.applied) {
    // Only the row's own step (index 0) losing is a stale save; the audit step failing is a fault, never told as "someone changed it".
    if (written.failed.includes(0)) throw agentXError("CHANGE_STALE", DESIGN_REVIEW_COMPANY_WORDS.stale);
    throw agentXError("RUNTIME_UNAVAILABLE", DESIGN_REVIEW_COMPANY_WORDS.unavailable);
  }
  return { ...next, revision, updatedBy: input.by };
}
