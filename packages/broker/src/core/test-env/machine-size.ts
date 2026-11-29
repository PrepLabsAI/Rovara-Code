// MEASURE: a project's machine size, from one place. Three rows live under the project's partition, none of them the proof row (`TESTENV#PROVE#`): nothing a worker says here can approve an environment.
//
//   TESTENV#MACHINE_CHOICE                        the override a company owner/admin or the project's administrator chose (one of the listed rows), replaced by a later choice;
//   TESTENV#MACHINE_USE#<time>#<operation id>     one measured run (what a worker reported on its result and the size it ran on), kept 30 days, newest first by its sort key;
//   TESTENV#MACHINE_PICK#<workspace id>           the size and reason picked for that workspace's latest machine start (written by the picker, read when its runs end).
// `decideMachine` is the only reader that turns them into a size (contracts' `pickMachine`).
import {
  MACHINE_RECENT_RUNS, MACHINE_SIZE_ROWS, agentXError, machineCostWords, machineRowLabel, pickMachine, projectPk, readMachineUse, readMachineReason, when, x86RowOf,
  type DocumentKey, type MachinePickResult, type MachineReason, type MachineRun, type MachineUse, type OrgId,
} from "@agentx/contracts";
import { documentOf, expired, expiryOf, type TestEnvDeps } from "./deps.js";

/** A measured run and a pick are kept this long. */
export const MACHINE_KEEP_MS = 30 * 86_400_000;
const ENTITY_CHOICE = "TEST_ENV_MACHINE_CHOICE";
const ENTITY_USE = "TEST_ENV_MACHINE_USE";
const ENTITY_PICK = "TEST_ENV_MACHINE_PICK";
const USE_PREFIX = "TESTENV#MACHINE_USE#";

export const testEnvMachineChoiceKey = (orgId: OrgId, project: string): DocumentKey => ({ pk: projectPk(orgId, project), sk: "TESTENV#MACHINE_CHOICE" });
export const machineUseKey = (orgId: OrgId, project: string, at: string, operationId: string): DocumentKey => ({ pk: projectPk(orgId, project), sk: `${USE_PREFIX}${at}#${operationId}` });
export const machinePickKey = (orgId: OrgId, project: string, workspaceId: string): DocumentKey => ({ pk: projectPk(orgId, project), sk: `TESTENV#MACHINE_PICK#${workspaceId}` });

type Row = Record<string, unknown>;
const readRow = async (deps: Pick<TestEnvDeps, "store" | "now">, key: DocumentKey): Promise<Row | undefined> => {
  const item = (await deps.store.get(key)) as Row | undefined;
  return item === undefined || expired(item, deps.now()) ? undefined : item;
};
const owned = (row: Row, entity: string, orgId: OrgId, project: string): boolean => row["entityType"] === entity && row["orgId"] === orgId && row["project"] === project;

/** The sizes a person may choose: the x86 rows. (A stored ARM choice from before still reads, as the x86 row with the same shape.) */
export const CHOOSABLE_MACHINE_ROWS = MACHINE_SIZE_ROWS.filter((row) => row.chip === "x86_64");

/** Stores the override. The id must be one of the choosable rows (anything else is refused without being repeated). */
export async function setMachineChoice(deps: Pick<TestEnvDeps, "store" | "now">, input: { orgId: OrgId; project: string; rowId: unknown }): Promise<{ rowId: string }> {
  const rowId = input.rowId;
  if (typeof rowId !== "string" || !CHOOSABLE_MACHINE_ROWS.some((row) => row.id === rowId)) throw agentXError("CONFIG_INVALID", "rowId: choose one of the listed machine sizes");
  await deps.store.put({ item: documentOf({ ...testEnvMachineChoiceKey(input.orgId, input.project), entityType: ENTITY_CHOICE, orgId: input.orgId, project: input.project, rowId, chosenAt: new Date(deps.now()).toISOString() }) });
  return { rowId };
}

/** The chosen row id, or undefined (none, or a row that does not read back as a listed size). */
export async function readMachineChoice(deps: Pick<TestEnvDeps, "store" | "now">, orgId: OrgId, project: string): Promise<string | undefined> {
  const row = await readRow(deps, testEnvMachineChoiceKey(orgId, project));
  return row !== undefined && owned(row, ENTITY_CHOICE, orgId, project) && x86RowOf(row["rowId"]) !== undefined ? (row["rowId"] as string) : undefined;
}

/** The project's newest measured runs, newest first. A row that does not read back as a run is skipped. */
export async function readMachineRuns(deps: Pick<TestEnvDeps, "store" | "now">, orgId: OrgId, project: string): Promise<MachineRun[]> {
  const page = await deps.store.query({ pk: projectPk(orgId, project), sk: { op: "beginsWith", prefix: USE_PREFIX }, descending: true, limit: MACHINE_RECENT_RUNS * 2 });
  const runs: MachineRun[] = [];
  for (const row of page.items as Row[]) {
    if (!owned(row, ENTITY_USE, orgId, project) || expired(row, deps.now())) continue;
    const use = readMachineUse(row["use"]);
    if (use !== undefined) runs.push({ ...(typeof row["rowId"] === "string" ? { rowId: row["rowId"] } : {}), use });
  }
  return runs.slice(0, MACHINE_RECENT_RUNS);
}

/** The size and reason for the project's next machine start: its override, its recent runs, and the defaults. */
export async function decideMachine(deps: Pick<TestEnvDeps, "store" | "now">, orgId: OrgId, project: string): Promise<MachinePickResult> {
  const [override, runs] = await Promise.all([readMachineChoice(deps, orgId, project), readMachineRuns(deps, orgId, project)]);
  return pickMachine({ override, runs });
}

/** Remembers the pick a workspace's machine start used, so the runs that end on that machine are recorded against the size they had. */
export async function recordMachinePick(deps: Pick<TestEnvDeps, "store" | "now">, input: { orgId: OrgId; project: string; workspaceId: string; pick: MachinePickResult }): Promise<void> {
  const now = deps.now();
  await deps.store.put({ item: documentOf({ ...machinePickKey(input.orgId, input.project, input.workspaceId), entityType: ENTITY_PICK, orgId: input.orgId, project: input.project, rowId: input.pick.rowId, reason: input.pick.reason, pickedAt: new Date(now).toISOString(), ...expiryOf(now + MACHINE_KEEP_MS) }) });
}

/** The pick recorded for a workspace's latest machine start, or undefined (none, expired, or not readable). */
export async function readMachinePick(deps: Pick<TestEnvDeps, "store" | "now">, orgId: OrgId, project: string, workspaceId: string): Promise<{ rowId: string; reason: MachineReason } | undefined> {
  const row = await readRow(deps, machinePickKey(orgId, project, workspaceId));
  const reason = row === undefined ? undefined : readMachineReason(row["reason"]);
  return row !== undefined && owned(row, ENTITY_PICK, orgId, project) && typeof row["rowId"] === "string" && x86RowOf(row["rowId"]) !== undefined && reason !== undefined ? { rowId: row["rowId"], reason } : undefined;
}

/** Keeps one measured run. The sort key carries the operation's end time (as recorded on the operation, so a repeat of its result finds the same key) and the write is refused if the key is there, so a repeat adds nothing. */
export async function recordMachineRun(deps: Pick<TestEnvDeps, "store" | "now">, input: { orgId: OrgId; project: string; operationId: string; endedAt: string; use: MachineUse; rowId?: string | undefined }): Promise<void> {
  await deps.store.put({
    item: documentOf({ ...machineUseKey(input.orgId, input.project, input.endedAt, input.operationId), entityType: ENTITY_USE, orgId: input.orgId, project: input.project, operationId: input.operationId, use: input.use, ...(input.rowId === undefined ? {} : { rowId: input.rowId }), ...expiryOf(deps.now() + MACHINE_KEEP_MS) }),
    condition: when.absent(),
  });
}

export interface MachineSizeView {
  /** What the next machine start gets, with the override applied. */
  pick: MachinePickResult;
  /** What it would get without the override. */
  auto: MachinePickResult;
  override: string | null;
  /** The p95 numbers the pick read, or none while nothing is measured. */
  measured: { runs: number; peakMemoryMiB: number | null; wallMs: number | null };
  choices: readonly { id: string; label: string; costNote?: string }[];
}

/** What the machine-size page shows: the pick, what it would be without the override, the override, and what was measured. */
export async function machineSizeView(deps: Pick<TestEnvDeps, "store" | "now">, orgId: OrgId, project: string): Promise<MachineSizeView> {
  const [override, runs] = await Promise.all([readMachineChoice(deps, orgId, project), readMachineRuns(deps, orgId, project)]);
  const auto = pickMachine({ runs });
  return {
    pick: pickMachine({ override, runs }), auto,
    override: override === undefined ? null : x86RowOf(override)!.id,
    measured: { runs: auto.reason.runs ?? 0, peakMemoryMiB: auto.reason.peakMemoryMiB ?? null, wallMs: auto.reason.wallMs ?? null },
    choices: CHOOSABLE_MACHINE_ROWS.map((row) => { const costNote = machineCostWords(row.id); return { id: row.id, label: machineRowLabel(row.id)!, ...(costNote === undefined ? {} : { costNote }) }; }),
  };
}
