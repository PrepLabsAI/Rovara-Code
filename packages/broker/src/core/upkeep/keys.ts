// Nightly upkeep (lead 4 N1): the rows. ONE partition per company AND project, `ORG#<company>#UPKEEP#<project>` (companyScoped), built only from a checked company id and project name, so the company purge removes
// them by key and no read of one project reaches another's. Rows only, never files; no person's id or words are kept (who switched it is in the audit record), so the person erase has no step here.
//   SETTINGS               the switch: `enabled` and when it changed (off by default: no row, or any row that does not read, is OFF)
//   LAST                   the last night that ran: the day, the default-branch commits it saw (so a night with nothing new is skipped), and how it ended (fixed words)
//   NIGHT#<day>            one row per night that was decided (fixed outcome words only; the setup page lists the last seven)
//   WIKIDRIFT              the free freshness check's state: the default-branch commits it last saw, when it first saw them, when it last ran and what it found (it is NOT part of the wiki's own rows, so it is not cleared with them)
//   WIKISTATUS             the last time the wiki's AI upkeep (nightly refresh or automatic build) ran or did not, and the plain reason (shown on the wiki's freshness line instead of silence)
//   WIKIAUTOSWITCH         the project's switch for the automatic build and upkeep (batch WIKI-AUTO-SWITCH): `on` and when it changed; no row, a damaged row or an unreadable store: OFF
//   WIKIAUTO               the automatic build's own state: the repositories it last built for and how that ended. It is kept when "Delete wiki" removes the wiki, so a wiki a person deleted is never rebuilt by itself
//   NOTICE#<month>#<why>   the one admins' notice of a pause per month and reason (the dedupe marker)
import { INDEX_EXPIRY_ATTRIBUTE, OrgIdSchema, AGENTX_NAME_PATTERN, UPKEEP_PAUSE_REASONS, UpkeepMonthSchema, companyScoped, type DocumentKey, type OrgId, type UpkeepPauseReason } from "@agentx/contracts";

export interface UpkeepScope { orgId: OrgId; project: string }

/** The kept rows live this long (a pause marker must outlive its month). */
export const UPKEEP_KEEP_SECONDS = 62 * 86_400;

export function upkeepPartition(scope: UpkeepScope): string {
  const orgId = OrgIdSchema.parse(scope.orgId);
  if (!AGENTX_NAME_PATTERN.test(scope.project)) throw new Error("not a project name");
  return companyScoped(orgId, `UPKEEP#${scope.project}`);
}
export const upkeepSettingsKey = (scope: UpkeepScope): DocumentKey => ({ pk: upkeepPartition(scope), sk: "SETTINGS" });
export const upkeepLastKey = (scope: UpkeepScope): DocumentKey => ({ pk: upkeepPartition(scope), sk: "LAST" });
export const upkeepWikiDriftKey = (scope: UpkeepScope): DocumentKey => ({ pk: upkeepPartition(scope), sk: "WIKIDRIFT" });
export const upkeepWikiStatusKey = (scope: UpkeepScope): DocumentKey => ({ pk: upkeepPartition(scope), sk: "WIKISTATUS" });
export const upkeepWikiAutoKey = (scope: UpkeepScope): DocumentKey => ({ pk: upkeepPartition(scope), sk: "WIKIAUTO" });
/** The project's "Build and keep this project's wiki up to date automatically" switch (batch WIKI-AUTO-SWITCH). No row: OFF. */
export const upkeepWikiAutoSwitchKey = (scope: UpkeepScope): DocumentKey => ({ pk: upkeepPartition(scope), sk: "WIKIAUTOSWITCH" });
/** The company's default for new projects (batch WIKI-AUTO-SWITCH): one row per company. No row: ON. */
export const wikiAutoDefaultKey = (orgId: OrgId): DocumentKey => ({ pk: companyScoped(OrgIdSchema.parse(orgId), "WIKIAUTODEFAULT"), sk: "DEFAULT" });
export function upkeepNightKey(scope: UpkeepScope, day: string): DocumentKey {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(day)) throw new Error("not a day");
  return { pk: upkeepPartition(scope), sk: `NIGHT#${day}` };
}
export function upkeepNoticeKey(scope: UpkeepScope, month: string, reason: UpkeepPauseReason): DocumentKey {
  if (!UpkeepMonthSchema.safeParse(month).success || !UPKEEP_PAUSE_REASONS.includes(reason)) throw new Error("not an upkeep notice");
  return { pk: upkeepPartition(scope), sk: `NOTICE#${month}#${reason}` };
}
export const upkeepExpiryOf = (nowMs: number): { [INDEX_EXPIRY_ATTRIBUTE]: number } => ({ [INDEX_EXPIRY_ATTRIBUTE]: Math.floor(nowMs / 1000) + UPKEEP_KEEP_SECONDS });
