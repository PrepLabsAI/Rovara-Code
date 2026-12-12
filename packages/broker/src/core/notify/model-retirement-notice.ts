// Model retirement notices: a company's admins are told, in time, that a model its agents use will stop being served (the chat and email path every admin notice takes, `tellAdminNotice`).
// The dates are data from the model's provider (the gateway's offered answer: `retiring` on a model still offered, `retired` on one already shut down); nothing here knows a model or a date by itself.
// A company is told at three moments for each model: 30 days before, 7 days before, and on the day (and, if the first sight is late, once for the nearest moment passed). Each moment is told ONCE: a marker row
// (`ORG#<company>#MODEL_RETIRING_TOLD` / `<model>#<stage>#<day>`, written while absent) stops a second sweep, a second worker or a drained-and-deleted pending row from telling it again. The pending row's words are fixed
// (no model name, no text from anywhere): the company's settings page, which reads the same data, says which model and what to switch to.
import { OrgIdSchema, companyScoped, when, type DocumentStore, type OrgId } from "@agentx/contracts";
import { daysUntilRetirement, retirementDayMs } from "@preplabsai/rovara-gateway-client/retired-models";
import type { AdminNoticeKind } from "../notifier/web-drain.js";

export const RETIREMENT_NOTICE_STAGES = ["30d", "7d", "day"] as const;
export type RetirementNoticeStage = (typeof RETIREMENT_NOTICE_STAGES)[number];
/** Days before the day at which each earlier moment starts. */
export const RETIREMENT_NOTICE_DAYS = Object.freeze({ "30d": 30, "7d": 7 });

/**
 * The moment a company should have been told by now for a model that is retiring on `day` (YYYY-MM-DD, UTC): "day" on and after the day, "7d" from 7 days before, "30d" from 30 days before, else undefined (too early).
 * Pure: the clock is the argument. A day that is not real tells nothing.
 */
export function retirementNoticeStage(day: string, nowMs: number): RetirementNoticeStage | undefined {
  const left = daysUntilRetirement(day, nowMs);
  if (left === undefined) return undefined;
  if (left <= 0) return "day";
  if (left <= RETIREMENT_NOTICE_DAYS["7d"]) return "7d";
  if (left <= RETIREMENT_NOTICE_DAYS["30d"]) return "30d";
  return undefined;
}

/** A model that was shut down long ago is not news: nothing is told for a day more than this many days past. */
export const RETIREMENT_NOTICE_LATE_DAYS = 14;

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u;
const markerKey = (companyId: OrgId, model: string, stage: RetirementNoticeStage, day: string) => ({ pk: companyScoped(companyId, "MODEL_RETIRING_TOLD"), sk: `${model}#${stage}#${day}` });
/** A short, fixed-shape id for the pending row (the queue's id pattern allows 64 letters, digits, `_` and `-`). */
const noticeIdOf = (model: string, stage: RetirementNoticeStage, day: string): string => {
  let hash = 0;
  for (const ch of `${model}|${stage}|${day}`) hash = (Math.imul(hash, 31) + ch.codePointAt(0)!) >>> 0;
  return `mr-${day.replaceAll("-", "")}-${stage}-${hash.toString(36)}`;
};

export interface RetirementSweepPorts {
  store: Pick<DocumentStore, "get" | "put" | "delete">;
  /** The model this company pinned (its engine model), undefined when it chose none (the install default is then the install's to move). */
  pinned(companyId: OrgId): Promise<string | undefined>;
  /** What the gateway says of the company's models: still offered with a day, or shut down with its day. Throws when it cannot be read (nothing is told then). */
  list(companyId: OrgId): Promise<{ retiring?: readonly { model: string; on: string }[] | undefined; retired?: readonly { model: string; on: string }[] | undefined }>;
  adminsOf(companyId: OrgId): Promise<readonly string[]>;
  tellAdmins(notice: { orgId: string; developerIds: readonly string[]; noticeId: string; kind: AdminNoticeKind }): Promise<number>;
  now(): number;
  log?: (entry: Record<string, unknown>) => void;
}

/**
 * One company's sweep: if the model its agents are pinned to has a retirement day within the notice window, tell the moment's notice to its admins, once. Never throws; answers how many notices were told (0 or 1).
 * Only a model the company PINNED is told (a model the company never chose is the install's to move), and only for the moments in the table above.
 */
export async function sweepModelRetirement(ports: RetirementSweepPorts, companyId: OrgId): Promise<number> {
  const log = ports.log ?? ((): void => undefined);
  try {
    if (!OrgIdSchema.safeParse(companyId).success) return 0;
    const model = await ports.pinned(companyId);
    if (model === undefined || !MODEL.test(model)) return 0;
    const list = await ports.list(companyId);
    const row = [...(list.retiring ?? []), ...(list.retired ?? [])].find((entry) => entry.model === model);
    if (row === undefined) return 0;
    const nowMs = ports.now();
    const dayMs = retirementDayMs(row.on);
    if (dayMs === undefined || nowMs - dayMs > RETIREMENT_NOTICE_LATE_DAYS * 86_400_000) return 0;
    const stage = retirementNoticeStage(row.on, nowMs);
    if (stage === undefined) return 0;
    const marker = markerKey(companyId, model, stage, row.on);
    if ((await ports.store.get(marker)) !== undefined) return 0;
    const first = await ports.store.put({ item: { ...marker, entityType: "MODEL_RETIRING_TOLD", orgId: companyId, model, stage, day: row.on, at: new Date(nowMs).toISOString() }, condition: when.absent() });
    if (!first.applied) return 0;
    const admins = await ports.adminsOf(companyId);
    if (admins.length === 0) { await ports.store.delete({ key: marker }).catch(() => undefined); return 0; }
    const written = await ports.tellAdmins({ orgId: companyId, developerIds: admins, noticeId: noticeIdOf(model, stage, row.on), kind: "model_retiring" });
    if (written === 0) { await ports.store.delete({ key: marker }).catch(() => undefined); return 0; }
    log({ event: "model_retirement_notice", stage });
    return 1;
  } catch {
    log({ event: "model_retirement_notice_failed" });
    return 0;
  }
}
