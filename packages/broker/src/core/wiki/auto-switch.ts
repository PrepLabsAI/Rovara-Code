// The wiki's AUTOMATIC build and upkeep switch, per project, and the company's default for new projects (batch WIKI-AUTO-SWITCH; owner decision 2026-12-13: auto-build is per project, based on the admin asking).
//
//   - The project's switch is ONE row per company AND project (`upkeepWikiAutoSwitchKey`; company and project in its key AND its body). Only exactly this company's and project's `on: true` row is ON: no row, a damaged row, a row
//     naming another company or project and an unreadable store are all OFF. An existing project never had a row, so nothing builds or refreshes by itself there until an admin asks.
//   - The company's default is ONE row per company (`wikiAutoDefaultKey`). Never saved: ON (the owner's default for new projects). A row that does not read, or that names another company, is OFF (a doubt spends nothing).
//   - A new project takes the company's default (or the choice made at connect) as its OWN explicit row, written when the project is connected; the default read later never moves a project that has a row.
//   - Who changes them, and the audit record written before the change, are the callers' (core/wiki-build/controls.ts for the project, core-host/wiki-auto-default-routes.ts for the company).
import { OrgIdSchema, type DocumentStore, type OrgId } from "@agentx/contracts";
import { upkeepWikiAutoSwitchKey, wikiAutoDefaultKey } from "../upkeep/keys.js";

export interface WikiAutoSwitchDeps { store: Pick<DocumentStore, "get" | "put">; companyId: OrgId; now: () => number }
export interface WikiAutoRow { on: boolean; changedAt?: string }

/** The project's switch row as the store says now. Never throws. */
export async function readWikiAutoSwitchRow(deps: Pick<WikiAutoSwitchDeps, "store" | "companyId">, project: string): Promise<WikiAutoRow> {
  try {
    const row = await deps.store.get(upkeepWikiAutoSwitchKey({ orgId: deps.companyId, project }));
    if (row === undefined || row["entityType"] !== "WIKI_AUTO_SWITCH" || row["orgId"] !== deps.companyId || row["project"] !== project) return { on: false };
    return { on: row["on"] === true, ...(typeof row["changedAt"] === "string" ? { changedAt: row["changedAt"] } : {}) };
  } catch { return { on: false }; }
}

/** Whether Rovara builds and keeps this project's wiki up to date by itself. Never throws; anything unreadable is OFF. */
export async function readWikiAutoSwitch(deps: Pick<WikiAutoSwitchDeps, "store" | "companyId">, project: string): Promise<boolean> {
  return (await readWikiAutoSwitchRow(deps, project)).on;
}

/** Writes the project's switch. THROWS when it cannot write. `by`: a person's change on the settings, or the company's default taken when the project was connected. */
export async function writeWikiAutoSwitch(deps: WikiAutoSwitchDeps, project: string, on: boolean, by: "person" | "connect" = "person"): Promise<void> {
  const orgId = OrgIdSchema.parse(deps.companyId);
  await deps.store.put({ item: { ...upkeepWikiAutoSwitchKey({ orgId, project }), entityType: "WIKI_AUTO_SWITCH", orgId, project, on, by, changedAt: new Date(deps.now()).toISOString() } });
}

/** The company's default for new projects. Never saved: ON. A row that does not read: OFF. Never throws. */
export async function readWikiAutoDefault(deps: Pick<WikiAutoSwitchDeps, "store" | "companyId">): Promise<WikiAutoRow> {
  try {
    const row = await deps.store.get(wikiAutoDefaultKey(deps.companyId));
    if (row === undefined) return { on: true };
    if (row["entityType"] !== "WIKI_AUTO_DEFAULT" || row["orgId"] !== deps.companyId) return { on: false };
    return { on: row["on"] === true, ...(typeof row["changedAt"] === "string" ? { changedAt: row["changedAt"] } : {}) };
  } catch { return { on: false }; }
}

/** Writes the company's default. THROWS when it cannot write. */
export async function writeWikiAutoDefault(deps: WikiAutoSwitchDeps, on: boolean): Promise<void> {
  const orgId = OrgIdSchema.parse(deps.companyId);
  await deps.store.put({ item: { ...wikiAutoDefaultKey(orgId), entityType: "WIKI_AUTO_DEFAULT", orgId, on, changedAt: new Date(deps.now()).toISOString() } });
}

/**
 * A project was just connected: its own explicit row, from the person's choice at connect or, when none was made, the company's default. `record` is the audit record, written BEFORE the row (a record that cannot be written
 * writes no row). Never throws: a row that could not be written leaves the project OFF (nothing is spent), and the answer says so. Answers the choice that was written.
 */
export async function takeWikiAutoAtConnect(deps: WikiAutoSwitchDeps, project: string, choice: boolean | undefined, record?: (details: { on: boolean; fromDefault: boolean }) => Promise<void>): Promise<{ written: boolean; on: boolean }> {
  const on = choice ?? (await readWikiAutoDefault(deps)).on;
  try {
    if (record !== undefined) await record({ on, fromDefault: choice === undefined });
    await writeWikiAutoSwitch(deps, project, on, "connect");
    return { written: true, on };
  } catch { return { written: false, on: false }; }
}
