// EVENTS-3: the digest that says two audit events are the same facts. A retry of one event must be harmless even at a later moment, so the digest leaves out `time` (and `display`, which the collector never keeps).
// Both sides use it: `stageAuditEvent` keeps it on the staged row (a same-facts retry is accepted, other facts under the same id refuse the change) and the collector keeps it in the receipt (`digestV: 2`).
// A receipt from before EVENTS-3 has no `digestV` and holds the digest WITH the time (`factsDigestV1`), so a redelivered old event is still a duplicate, never "id reused for other facts".
import { createHash } from "node:crypto";
import type { JsonValue } from "@agentx/contracts";
import { auditCanonicalV1 } from "@agentx/contracts/audit-record-v1";
import type { AuditEventShape } from "@preplabsai/rovara-code-api";

export const DIGEST_VERSION = 2;

/** Plain JSON: no undefined member. */
export const plain = <T>(value: T): JsonValue => JSON.parse(JSON.stringify(value)) as JsonValue;

const noDisplay = <T extends { type: string; id: string }>(ref: T): Pick<T, "type" | "id"> => ({ type: ref.type, id: ref.id });
/** A display name is personal text that nothing can erase from the events table yet, so ids only are kept and digested (names are joined when the trail is read). */
export function withoutDisplayNames(event: AuditEventShape): AuditEventShape {
  const { actor, onBehalfOf, approvedBy, targets, ...rest } = event;
  return {
    ...rest, actor: noDisplay(actor),
    ...(onBehalfOf === undefined ? {} : { onBehalfOf: noDisplay(onBehalfOf) }),
    ...(approvedBy === undefined ? {} : { approvedBy: approvedBy.map(noDisplay) }),
    ...(targets === undefined ? {} : { targets: targets.map(noDisplay) }),
  };
}

const sha = (value: JsonValue): string => createHash("sha256").update(auditCanonicalV1(value)).digest("hex");

/** The facts of an event: everything but its time. */
export function factsDigest(event: AuditEventShape): string {
  const facts: Partial<AuditEventShape> = withoutDisplayNames(event);
  delete facts.time;
  return sha(plain(facts));
}

/** The digest of receipts written before `digestV` existed: the event with its time. */
export const factsDigestV1 = (event: AuditEventShape): string => sha(plain(withoutDisplayNames(event)));
