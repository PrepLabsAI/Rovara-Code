// Port lane P6 (item L2, review H1/M2), rebuilt for the event log (EVENTS-3): Code's default `audit-sink`. The audit record COMMITS WITH THE CHANGE, as the port says (`audit-sink.ts`): `stage` returns the outbox step
// of the event (`events/stage.ts`) for the caller's own document-store transaction, so a change that is refused, lost to a competing writer, or interrupted before its transaction commits leaves NO event, and a change
// that commits always leaves one. The relay hands the event to the event queue and the collector stores it (`events/collect.ts`); nothing here writes the audit table.
//
// The step is accepted when the event id is new or the row holds the same facts, and refuses the transaction when the id is used for other facts, as the sink's `AUDIT#` rows did.
// Moved out of the retired `@agentx/local-adapters` (issue #1538): the hosted product registers this sink.
import { AuditLogError, companyLog, type AuditEvent, type AuditSink, type DocumentStore, type TransactItem } from "@agentx/contracts";
import { stageAuditEvent } from "../../../events/stage.js";
import { toAuditEventV2 } from "../../../events/legacy-event.js";

type Line = (entry: Record<string, unknown>) => void;
const warn: Line = (line) => console.warn(JSON.stringify(line));

/** The outbox step of an audit event of the sink's own format. Names of facts the log could not carry are logged (names only, never values). */
export function stageAuditOf(event: AuditEvent, log: Line = warn): Extract<TransactItem, { kind: "put" }> {
  const { event: mapped, dropped, overflow } = toAuditEventV2(event);
  if (dropped.length > 0 || overflow.length > 0) companyLog(event.companyId, log)({ event: "audit.detail_dropped", action: event.action, ...(dropped.length > 0 ? { keys: dropped } : {}), ...(overflow.length > 0 ? { overflow } : {}) });
  return stageAuditEvent(mapped);
}

export interface DocumentAuditSinkOptions {
  /** The store the events go to (the State table); asked when `record` is called, so the registry's `storage` adapter (which may be a plug-in loaded later) is the one used. */
  store: () => Pick<DocumentStore, "transact">;
  log?: Line;
}

export class DocumentAuditSink implements AuditSink {
  readonly #options: DocumentAuditSinkOptions;

  constructor(options: DocumentAuditSinkOptions) {
    this.#options = options;
  }

  stage(event: AuditEvent): readonly TransactItem[] {
    return [stageAuditOf(event, this.#options.log)];
  }

  async record(event: AuditEvent): Promise<void> {
    const step = stageAuditOf(event, this.#options.log);
    let result;
    try {
      result = await this.#options.store().transact([step]);
    } catch (error) {
      throw new AuditLogError("the audit record could not be written", { cause: error });
    }
    if (!result.applied) throw new AuditLogError("the audit event id is already used for other facts");
  }
}
