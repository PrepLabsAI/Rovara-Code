// L4-U5: the ONE message the project's admins get when its setup broke (design 3c: "one card for the project, not one per task"). It goes through the one notifier's web sink, as the nightly upkeep notice does (`tellPeople`): a
// pending row per admin, drained to the chats and the email they chose, in fixed words, only while they still administer the project and the setup is still broken. This file is the identity of the notice and the marker
// that makes it once:
//   - one notice per (company, project, re-check): the marker row `REPAIR_TOLD#<re-check key>` in the project's setup partition is written first and only while absent, so a second reader of the same break writes nothing;
//   - the subject id of the pending row is `setup-<16 hex of the re-check key>-<project>`, which no session id and no upkeep subject looks like;
//   - who is told is the host's recipient read (the project's admins and the company's owners and admins, live), re-checked at delivery; nobody to tell, or a failed read, gives the marker back so a later read tries again.
import { AGENTX_NAME_PATTERN, OrgIdSchema, when, type DocumentKey, type DocumentStore, type OrgId } from "@agentx/contracts";
import type { Teller } from "../notifier/web-sink.js";
import { upkeepExpiryOf } from "../upkeep/keys.js";
import { setupPartition } from "../environment/keys.js";

const KEY = /^[0-9a-f]{16,64}$/u;

export function repairToldKey(orgId: OrgId, project: string, recheckKey: string): DocumentKey {
  if (!KEY.test(recheckKey)) throw new Error("not a re-check key");
  return { pk: setupPartition(orgId, project), sk: `REPAIR_TOLD#${recheckKey}` };
}
/** The marker lives 62 days, as long as the re-check rows and the upkeep notice markers (the same expiry helper, so the store's expiry attribute is named in one place). */
export const repairToldExpiryOf = upkeepExpiryOf;

/** The pending row's subject id for this notice (the place a session id has on a task's row). */
export function setupBrokenSubjectId(parts: { project: string; recheckKey: string }): string {
  if (!AGENTX_NAME_PATTERN.test(parts.project) || !KEY.test(parts.recheckKey)) throw new Error("not a setup notice identity");
  return `setup-${parts.recheckKey.slice(0, 16)}-${parts.project}`;
}
const SUBJECT = /^setup-([0-9a-f]{16})-(.+)$/u;
/** The parts of a setup notice's subject id, or undefined when it is not one (a session id and an upkeep subject are never read as one). */
export function setupBrokenSubjectOf(subjectId: string): { prefix: string; project: string } | undefined {
  const match = SUBJECT.exec(subjectId);
  if (match === null || !AGENTX_NAME_PATTERN.test(match[2]!)) return undefined;
  return { prefix: match[1]!, project: match[2]! };
}

/** The most people one notice names. */
const RECIPIENTS_MAX = 50;
const PERSON = /^[a-f0-9]{64}$/u;

/**
 * Tells the project's admins ONCE per company, project and re-check that its setup stopped working: a marker row (`REPAIR_TOLD#<re-check key>`) is written first and only while absent, so a second reader of the same break tells
 * nobody, however many tasks or workers see it; the winner tells each person `recipients` names (the project's admins and the company's owners and admins, as the host reads them now) through the notifier. Nobody to tell, a recipient
 * read that failed, or a person the notifier could not reach gives the marker back so a later read tries again. Never throws: a notice is never a reason for a re-check to fail. Answers how many people were told.
 */
export async function tellSetupBroken(
  deps: { store: Pick<DocumentStore, "get" | "put" | "delete">; tell: Teller; now?: () => Date; log?: (entry: Record<string, unknown>) => void; recipients(orgId: OrgId, project: string): Promise<readonly string[]> },
  input: { orgId: OrgId; project: string; recheckKey: string },
): Promise<{ told: number; deduped: boolean }> {
  const log = deps.log ?? ((): void => undefined);
  try {
    const orgId = OrgIdSchema.parse(input.orgId);
    const nowMs = (deps.now ?? (() => new Date()))().getTime();
    const subjectId = setupBrokenSubjectId({ project: input.project, recheckKey: input.recheckKey });
    const marker = repairToldKey(orgId, input.project, input.recheckKey);
    // A read first (cheap), so a break read many times costs one write at most.
    if ((await deps.store.get(marker)) !== undefined) return { told: 0, deduped: true };
    const first = await deps.store.put({ item: { ...marker, entityType: "SETUP_REPAIR_TOLD", orgId, project: input.project, key: input.recheckKey, at: new Date(nowMs).toISOString(), ...repairToldExpiryOf(nowMs) }, condition: when.absent() });
    if (!first.applied) return { told: 0, deduped: true };
    const giveBack = async (): Promise<{ told: number; deduped: boolean }> => { await deps.store.delete({ key: marker }).catch(() => undefined); return { told: 0, deduped: false }; };
    let people: string[];
    try {
      people = [...new Set((await deps.recipients(orgId, input.project)).filter((id) => PERSON.test(id)))].slice(0, RECIPIENTS_MAX);
    } catch (error) {
      log({ event: "setup_broken.notice_recipients_failed", error: error instanceof Error ? error.name : "unknown" });
      return await giveBack();
    }
    if (people.length === 0) return await giveBack();
    const result = await deps.tell({ kind: "setup_broken", subjectId }, people);
    if (result.failed > 0) { await giveBack(); return { told: result.told, deduped: false }; }
    return { told: result.told, deduped: false };
  } catch (error) {
    log({ event: "setup_broken.notice_failed", error: error instanceof Error ? error.name : "unknown" });
    return { told: 0, deduped: false };
  }
}
