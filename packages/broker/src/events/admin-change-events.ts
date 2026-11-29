// EVENTS-3: how an admin change ended, as an audit event. The change's own 30-day record (`ADMIN_CHANGE_AUDIT`: the workflow the confirm, apply, expiry and list paths read) stays; this is its audit role, kept a year with the rest of
// the trail. One event when a change ends (confirmed and applied, declined, expired, failed), staged in the SAME transaction as the step that ends it (the change's tables may be another table than State: a transaction may span them).
// Expiry is lazy (a pending change is expired when something next touches it), so `admin_change.expired` is written when the expiry is, not at the moment the ten minutes pass.
// The event names the change, its kind, the admin, how it was confirmed and (for a failure) an error CODE. It never carries the change's input, effect or result: no secret can enter the trail through it.
import type { AdminChangeOutcome } from "@agentx/contracts";
import type { AuditEventV2, CodeAuditAction } from "@preplabsai/rovara-code-api";
import { change } from "./company-events.js";
import { rawOutboxPut } from "./outbox-put.js";
import { stageAuditEvent } from "./stage.js";

const ACTIONS = { confirmed: "admin_change.confirmed", declined: "admin_change.declined", expired: "admin_change.expired", failed: "admin_change.failed" } as const satisfies Record<AdminChangeOutcome, CodeAuditAction>;

export interface AdminChangeEnding {
  company: string;
  at: string;
  changeId: string;
  kind: string;
  /** The admin's subject at their sign-in issuer. */
  admin: string;
  outcome: AdminChangeOutcome;
  /** How it was confirmed or declined (cli, slack, elicitation). */
  method?: string | undefined;
  /** For a failure: the error's code (a code, never its text). */
  errorCode?: string | undefined;
}

const reasonOf = (ending: AdminChangeEnding): string => {
  if (ending.outcome === "declined") return "declined";
  if (ending.outcome === "expired") return "expired";
  const code = (ending.errorCode ?? "failed").toLowerCase().replace(/[^a-z0-9_]/gu, "_");
  return /^[a-z]/u.test(code) ? code.slice(0, 64) : "failed";
};

export function adminChangeEvent(ending: AdminChangeEnding): AuditEventV2 {
  return {
    v: 2, id: `admin_change:${ending.changeId}`, company: ending.company, time: new Date(ending.at).toISOString(), action: ACTIONS[ending.outcome],
    outcome: ending.outcome === "confirmed" ? { result: "success" } : { result: ending.outcome === "declined" ? "denied" : "failure", reason: reasonOf(ending) },
    actor: { type: "person", id: ending.admin }, targets: [{ type: "admin_change", id: ending.changeId }],
    changes: [...change("kind", ending.kind), ...change("method", ending.method)],
  };
}

/** The raw step of the ending, for the State table (the one the relay reads). */
export const adminChangeEventStep = (stateTable: string, ending: AdminChangeEnding): ReturnType<typeof rawOutboxPut> => rawOutboxPut(stateTable, stageAuditEvent(adminChangeEvent(ending)));
