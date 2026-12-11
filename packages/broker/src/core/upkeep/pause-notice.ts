// Lead 4 N1: nightly upkeep stopped at its limit (the gateway refused an upkeep call with `upkeep_paused`, or the limit read says so before one was made). Tells the project's admins ONCE per company, project, month and reason,
// in fixed words, through the one notifier's web sink (`tellPeople`): the same inbox and chats as every other notice. A marker row (`NOTICE#<month>#<reason>`) is written first and only while absent, so a second pause of the same
// kind in the month tells nobody, however many nights or workers see it; the winner tells each person `recipients` names (the project's admins and the company's owners and admins, as the host reads them now). Nobody to tell, a
// recipient read that failed, or a person the notifier could not reach gives the marker back, so a later night tries again (the rows are keyed by person, so a person told twice has one row). Never throws: a notice is never a
// reason for the night to fail.
import { OrgIdSchema, upkeepMonthOf, upkeepSubjectId, when, type DocumentStore, type OrgId, type UpkeepPauseReason } from "@agentx/contracts";
import type { Teller } from "../notifier/web-sink.js";
import { upkeepExpiryOf, upkeepNoticeKey } from "./keys.js";

/** The most people one notice names. */
const RECIPIENTS_MAX = 50;
const PERSON = /^[a-f0-9]{64}$/u;

export async function tellUpkeepPaused(
  deps: { store: Pick<DocumentStore, "put" | "delete">; tell: Teller; now?: () => Date; log?: (entry: Record<string, unknown>) => void; recipients(orgId: OrgId, project: string): Promise<readonly string[]> },
  input: { orgId: OrgId; project: string; reason: UpkeepPauseReason; month?: string },
): Promise<{ told: number; deduped: boolean }> {
  const log = deps.log ?? ((): void => undefined);
  try {
    const orgId = OrgIdSchema.parse(input.orgId);
    const nowMs = (deps.now ?? (() => new Date()))().getTime();
    const month = input.month ?? upkeepMonthOf(nowMs);
    const subjectId = upkeepSubjectId({ project: input.project, month, reason: input.reason });
    const marker = upkeepNoticeKey({ orgId, project: input.project }, month, input.reason);
    const first = await deps.store.put({ item: { ...marker, entityType: "UPKEEP_NOTICE", orgId, project: input.project, month, reason: input.reason, at: new Date(nowMs).toISOString(), ...upkeepExpiryOf(nowMs) }, condition: when.absent() });
    if (!first.applied) return { told: 0, deduped: true };
    const giveBack = async (): Promise<{ told: number; deduped: boolean }> => { await deps.store.delete({ key: marker }).catch(() => undefined); return { told: 0, deduped: false }; };
    let people: string[];
    try {
      people = [...new Set((await deps.recipients(orgId, input.project)).filter((id) => PERSON.test(id)))].slice(0, RECIPIENTS_MAX);
    } catch (error) {
      log({ event: "upkeep.notice_recipients_failed", error: error instanceof Error ? error.name : "unknown" });
      return await giveBack();
    }
    if (people.length === 0) return await giveBack();
    const result = await deps.tell({ kind: "upkeep_paused", subjectId }, people);
    if (result.failed > 0) { await giveBack(); return { told: result.told, deduped: false }; }
    return { told: result.told, deduped: false };
  } catch (error) {
    log({ event: "upkeep.notice_failed", error: error instanceof Error ? error.name : "unknown" });
    return { told: 0, deduped: false };
  }
}
