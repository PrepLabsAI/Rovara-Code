// ONE-PROOF-PATH-DESIGN-1213, step P1: the broker's side of the ledger. Pure. The worker's `proof-pack.json` is UNTRUSTED input (read row by row against its schema, bound to the candidate's digest, bounded); the rows only the broker
// can know (a check it did not send, and why) are added; the ledger is then COMPLETED against the approved plan, so every planned check has a row: it ran, it could not run with a fixed reason, or (a worker that predates the pack, or a pack
// that names no row) "the run did not report this check". A row never makes a verdict better: a verdict that has a real result keeps it; only a check that has NO result reads its reason.
import {
  LedgerRowSchema, PROOF_PACK_MAX_BYTES, PROOF_PACK_SCHEMA_VERSION, PROOF_LEDGER_ROWS_MAX, ledgerVerdictReasonOf,
  type CouldntRunReason, type LedgerCheckKind, type LedgerRow, type PlanDocument, type ProofLedgerRecord, type WorkflowCheckPolicy,
} from "@agentx/contracts";

/** What the broker hands the keeper for a run's ledger: the rows it knows itself (a check it did not send, and why) and the selected commands in the order the worker numbers them. */
export interface LedgerKeepInput { rows: readonly LedgerRow[]; commands: ReadonlyArray<{ id: string; planner: boolean }> }

/** One check the approved plan (and the task's selected checks) holds. */
export interface PlannedCheck { checkId: string; kind: LedgerCheckKind }

const DIGEST = /^[a-f0-9]{64}$/u;
const READINESS = /^readiness:(0|[1-9]\d{0,5})$/u;

/** The selected commands in the order the worker numbers them (`readiness:<index>`): required, the kept proposed ones, the selected optional ones; a proposed (planner-written) check is `planner_command`. Absent policy: none. */
export function selectedCommandChecksOf(policy: Pick<WorkflowCheckPolicy, "required" | "optional" | "selectedOptionalIds" | "proposed" | "selectedProposedIds"> | undefined): Array<{ id: string; planner: boolean }> {
  if (policy === undefined) return [];
  const kept = policy.selectedProposedIds;
  const proposed = (policy.proposed ?? []).filter((check) => kept === undefined || kept.includes(check.id)).map((check) => ({ id: check.id, planner: true }));
  return [...policy.required.map((check) => ({ id: check.id, planner: false })), ...proposed, ...policy.optional.filter((check) => policy.selectedOptionalIds.includes(check.id)).map((check) => ({ id: check.id, planner: false }))];
}

/** Every check the plan holds that the ledger accounts for: the selected commands, the plan's page checks, signed-in checks and AI behaviour checks. (Scenarios join in P4, when the pack carries them; static readers and baseline scans are carried in every mode and have no planned row.) */
export function plannedChecksOf(plan: Pick<PlanDocument, "pageChecks" | "pageMeasures" | "signedInChecks" | "signedInMeasures" | "promptChecks"> | undefined, commands: ReadonlyArray<{ id: string; planner: boolean }> = []): PlannedCheck[] {
  const planned: PlannedCheck[] = commands.map((command) => ({ checkId: command.id, kind: command.planner ? "planner_command" as const : "verified_command" as const }));
  for (const check of plan?.pageChecks ?? []) planned.push({ checkId: check.id, kind: "page_check" });
  // BV: a measure check is a signed-out browser check, run in the same capture (`pm1`...).
  for (const check of plan?.pageMeasures ?? []) planned.push({ checkId: check.id, kind: "page_check" });
  for (const check of plan?.signedInChecks ?? []) planned.push({ checkId: check.id, kind: "signed_in_check" });
  // BVW2: a signed-in measure check is a signed-in check, run by the same runner (`sm1`...).
  for (const check of plan?.signedInMeasures ?? []) planned.push({ checkId: check.id, kind: "signed_in_check" });
  for (const check of plan?.promptChecks ?? []) planned.push({ checkId: check.id, kind: "prompt_check" });
  return planned.slice(0, PROOF_LEDGER_ROWS_MAX);
}

/**
 * The worker's pack, or undefined when there is none, it is over the cap, does not parse, is not version 3, or is bound to other code. Row by row: a row that does not fit its schema is dropped (so a later writer's new row kind never
 * costs the rows the broker does know), and a repeated check id keeps its first row. The pack's other parts (`testsRan`, `weakening`) are facts the later steps read (P2, P3, P6); P1 reads only the ledger and whether the round was clean.
 */
export function readProofPack(text: string | undefined, candidateDigest: string): { rows: LedgerRow[]; roundClean: boolean | undefined } | undefined {
  if (text === undefined || Buffer.byteLength(text, "utf8") > PROOF_PACK_MAX_BYTES || !DIGEST.test(candidateDigest)) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return undefined; }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const bound = record["bound"];
  if (record["schemaVersion"] !== PROOF_PACK_SCHEMA_VERSION || typeof bound !== "object" || bound === null || (bound as Record<string, unknown>)["headDigest"] !== candidateDigest) return undefined;
  const seen = new Set<string>();
  const rows: LedgerRow[] = [];
  for (const candidate of Array.isArray(record["ledger"]) ? record["ledger"].slice(0, PROOF_LEDGER_ROWS_MAX) : []) {
    const row = LedgerRowSchema.safeParse(candidate);
    if (!row.success || seen.has(row.data.checkId)) continue;
    seen.add(row.data.checkId);
    rows.push(row.data);
  }
  const round = record["round"];
  const clean = typeof round === "object" && round !== null ? (round as Record<string, unknown>)["clean"] : undefined;
  return { rows, roundClean: typeof clean === "boolean" ? clean : undefined };
}

/**
 * What the broker keeps of a run's ledger: the worker's rows (a `readiness:<n>` command row is renamed to the selected check it stands for and given that check's kind; one past the selected checks is dropped), under the rows the broker
 * itself knows (a check it did not send): the broker's row wins, because it is the one that knows what it sent. `workerPack` undefined: no worker ledger (`workerReported: false`).
 */
export function ledgerRecordOf(input: { candidateDigest: string; workerRows: readonly LedgerRow[] | undefined } & { brokerRows: LedgerKeepInput["rows"]; commands: LedgerKeepInput["commands"] }): ProofLedgerRecord {
  const rows = new Map<string, LedgerRow>();
  for (const row of input.workerRows ?? []) {
    const index = READINESS.exec(row.checkId)?.[1];
    if (index === undefined) { rows.set(row.checkId, row); continue; }
    const command = input.commands[Number(index)];
    if (command !== undefined) rows.set(command.id, { ...row, checkId: command.id, kind: command.planner ? "planner_command" : "verified_command" });
  }
  for (const row of input.brokerRows) rows.set(row.checkId, row);
  return { schemaVersion: 1, candidateDigest: input.candidateDigest, workerReported: input.workerRows !== undefined, rows: [...rows.values()].slice(0, PROOF_LEDGER_ROWS_MAX) };
}

/**
 * The complete ledger of a plan: one row per planned check. A row the record holds is used as it is; a planned check it has no row for could not be accounted for, and the reason says why: `worker_no_ledger` (no record, or the worker
 * reported none: an older worker), `capture_off` (no record, and this install keeps no run evidence at all: `captureOff`, for the kinds a browser or AI run takes), else `not_reported` (the worker wrote a pack and named no row for it).
 */
export function completeLedger(planned: readonly PlannedCheck[], record: Pick<ProofLedgerRecord, "workerReported" | "rows"> | undefined, options: { captureOff?: boolean } = {}): LedgerRow[] {
  const held = new Map((record?.rows ?? []).map((row) => [row.checkId, row] as const));
  return planned.map((check): LedgerRow => {
    const row = held.get(check.checkId);
    if (row !== undefined) return row;
    const reason: CouldntRunReason = record === undefined && options.captureOff === true && check.kind !== "verified_command" && check.kind !== "planner_command" ? "capture_off" : record?.workerReported === true ? "not_reported" : "worker_no_ledger";
    return { checkId: check.checkId, kind: check.kind, status: "couldnt_run", reason };
  });
}

/** The reason each check that could not run could not (a check that ran has none). */
export function couldntRunReasonsOf(ledger: readonly LedgerRow[]): ReadonlyMap<string, CouldntRunReason> {
  return new Map(ledger.flatMap((row) => (row.status === "couldnt_run" && row.reason !== undefined ? [[row.checkId, row.reason] as const] : [])));
}

/** The first ledger reason among the given check ids, as the verdict reason code the one requirement rule carries; undefined when none of them has a "couldn't run" row. */
export function ledgerVerdictReasonFor(reasons: ReadonlyMap<string, CouldntRunReason> | undefined, checkIds: readonly string[]): ReturnType<typeof ledgerVerdictReasonOf> | undefined {
  for (const id of checkIds) {
    const reason = reasons?.get(id);
    if (reason !== undefined) return ledgerVerdictReasonOf(reason);
  }
  return undefined;
}

