// MEASURE: the one place that decides which machine size a project's next worker launches as, and says why in plain words.
//
//   inputs   the project's override (a project admin's choice, one setting), the project's recent measured runs, and the defaults below;
//   output   a size (one of MACHINE_SIZE_ROWS) and a reason: a fixed code with the numbers behind it. The words are made here from the code (`machineReasonWords`), never stored.
//
// The rules are in the order they bind, and each says which reason it gives:
//   1. an override always wins ("admin_override"), whatever the measurements say, up to the largest row;
//   2. a run in the recent window that was killed for memory sets a floor one size above the size it ran on ("oom_retry"), for as long as that run is in the window;
//   3. with at least MACHINE_MIN_RUNS measured runs, the size must hold the p95 peak memory with MACHINE_MEMORY_HEADROOM to spare ("measured_memory"); beyond what auto-pick may choose it stops at the
//      auto limit and says so ("auto_limit");
//   4. with enough runs, p95 run time of an hour or more with the CPUs busy moves one size up ("measured_time");
//   5. otherwise the default holds ("measured_default"), or, with too few runs, the default is used ("unmeasured_default").
// Auto-pick only ever chooses between the default and the auto limit; the other rows are an override's.
import { z } from "zod";
import { MACHINE_LAUNCH_TYPES } from "./machine-size-launch.js";
import { MACHINE_MEMORY_HEADROOM, MACHINE_SIZE_ROWS, MAX_SUITE_MS, validPeakMemory, type MachineSizeRow } from "./machine-size.js";

/** The size a project starts on and falls back to: x86, 2 vCPU, 8 GB (m6i.large). Measured runs move a project up from here; an admin can choose any size. */
export const MACHINE_DEFAULT_ROW = "x86_64-2-8";
/** The largest size auto-pick may choose: x86, 8 vCPU, 32 GB. Larger sizes only by an override. */
export const MACHINE_AUTO_MAX_ROW = "x86_64-8-32";
/** Measured runs needed before memory or time moves the pick off the default. An out-of-memory kill needs one. */
export const MACHINE_MIN_RUNS = 3;
/** How many of the newest runs the pick reads. */
export const MACHINE_RECENT_RUNS = 20;
/** A run this long (p95) with busy CPUs gets one size more. */
export const MACHINE_LONG_RUN_MS = 60 * 60 * 1000;
/** Average CPU busy percent (p95 over the runs that reported it) from which a long run counts as CPU-bound. */
export const MACHINE_BUSY_PERCENT = 80;

/** What a worker reports about one run of a preparation or a task. Every field but the first two is optional: a worker that cannot read it leaves it out. */
export const MachineUseSchema = z.object({
  /** The most memory in use on the whole machine during the run, in MiB (total minus available, the OS and the worker included): what the size must hold. */
  peakMemoryMiB: z.number().refine(validPeakMemory, "peak memory out of range"),
  /** Wall time of the run, in milliseconds. */
  wallMs: z.number().int().min(0).max(MAX_SUITE_MS),
  /** Average share of CPU time that was busy during the run, 0 to 100. */
  cpuBusyPercent: z.number().min(0).max(100).optional(),
  /** The machine's kernel killed something for memory during the run. */
  oomKilled: z.boolean().optional(),
});
export type MachineUse = z.infer<typeof MachineUseSchema>;

/** A stored or posted use, read tolerantly: unknown fields are dropped and anything that does not read is "not measured", never an error. */
export function readMachineUse(value: unknown): MachineUse | undefined {
  const parsed = MachineUseSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export const MACHINE_REASON_CODES = ["admin_override", "oom_retry", "measured_memory", "auto_limit", "measured_time", "measured_default", "unmeasured_default"] as const;
export const MachineReasonSchema = z.object({
  code: z.enum(MACHINE_REASON_CODES),
  /** How many recent measured runs the pick read. */
  runs: z.number().int().min(0).max(MACHINE_RECENT_RUNS).optional(),
  /** The p95 peak memory it compared with the size, in MiB. */
  peakMemoryMiB: z.number().min(0).max(1_048_576).optional(),
  /** The p95 run time it compared, in milliseconds. */
  wallMs: z.number().int().min(0).max(MAX_SUITE_MS).optional(),
});
export type MachineReason = z.infer<typeof MachineReasonSchema>;

/** A reason stored on a record, read tolerantly (a code this build does not know is no reason). */
export function readMachineReason(value: unknown): MachineReason | undefined {
  const parsed = MachineReasonSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** One recent run: what it used and the size it ran on (absent when unknown). */
export interface MachineRun { rowId?: string | undefined; use: MachineUse }
export interface MachinePickResult { rowId: string; reason: MachineReason }

const X86_ROWS: readonly MachineSizeRow[] = MACHINE_SIZE_ROWS;
const rowById = (id: string | undefined): MachineSizeRow | undefined => MACHINE_SIZE_ROWS.find((row) => row.id === id);
const rankOf = (id: string): number => X86_ROWS.findIndex((row) => row.id === id);

/**
 * The x86 row an override or a run's size stands for: an x86 row as it is, and an `arm64-N-M` id that an earlier release stored as the x86 row of the same vCPUs and memory
 * (the one place an arm string is still read: a stored choice must not turn into the default size). Anything else: none.
 */
export function x86RowOf(rowId: unknown): MachineSizeRow | undefined {
  if (typeof rowId !== "string") return undefined;
  return rowById(rowId.replace(/^arm64-/, "x86_64-"));
}

/** Nearest-rank percentile of `values` (p from 0 to 100); undefined for no values. */
function percentile(values: readonly number[], p: number): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length))) - 1];
}

const oneUp = (rank: number): number => Math.min(rank + 1, X86_ROWS.length - 1);

/**
 * The size and the reason. `runs` newest first; only the newest MACHINE_RECENT_RUNS are read. Pure: the same inputs always give the same answer, a bigger p95 peak never gives a smaller size, and without an
 * override the answer is never below the default or above the auto limit unless an out-of-memory kill asks for more (never above the auto limit either: a project that needs more asks an admin to override).
 */
export function pickMachine(input: { override?: unknown; runs?: readonly MachineRun[] }): MachinePickResult {
  const override = x86RowOf(input.override);
  if (override !== undefined) return { rowId: override.id, reason: { code: "admin_override" } };
  const defaultRank = rankOf(MACHINE_DEFAULT_ROW);
  const maxRank = rankOf(MACHINE_AUTO_MAX_ROW);
  const runs = (input.runs ?? []).slice(0, MACHINE_RECENT_RUNS);
  const peaks = runs.map((run) => run.use.peakMemoryMiB);
  const p95Peak = percentile(peaks, 95);
  const p95Wall = percentile(runs.map((run) => run.use.wallMs), 95);
  const base = { runs: runs.length, ...(p95Peak === undefined ? {} : { peakMemoryMiB: Math.ceil(p95Peak) }), ...(p95Wall === undefined ? {} : { wallMs: p95Wall }) };

  // An out-of-memory kill: one size above the size that run had, for as long as it is in the window.
  const killedRanks = runs.filter((run) => run.use.oomKilled === true).map((run) => rankOf(x86RowOf(run.rowId)?.id ?? MACHINE_DEFAULT_ROW));
  if (killedRanks.length > 0) {
    const rank = Math.min(oneUp(Math.max(...killedRanks)), maxRank);
    return { rowId: X86_ROWS[rank]!.id, reason: { ...base, code: "oom_retry" } };
  }
  if (runs.length < MACHINE_MIN_RUNS) return { rowId: MACHINE_DEFAULT_ROW, reason: { code: "unmeasured_default", runs: runs.length } };

  const needMiB = (p95Peak ?? 0) * MACHINE_MEMORY_HEADROOM;
  const fitting = X86_ROWS.findIndex((row, rank) => rank >= defaultRank && row.memoryGiB * 1024 >= needMiB);
  if (fitting < 0 || fitting > maxRank) return { rowId: MACHINE_AUTO_MAX_ROW, reason: { ...base, code: "auto_limit" } };
  if (fitting > defaultRank) return { rowId: X86_ROWS[fitting]!.id, reason: { ...base, code: "measured_memory" } };

  const busy = percentile(runs.flatMap((run) => (run.use.cpuBusyPercent === undefined ? [] : [run.use.cpuBusyPercent])), 95);
  if ((p95Wall ?? 0) >= MACHINE_LONG_RUN_MS && busy !== undefined && busy >= MACHINE_BUSY_PERCENT && defaultRank < maxRank) {
    return { rowId: X86_ROWS[Math.min(oneUp(defaultRank), maxRank)]!.id, reason: { ...base, code: "measured_time" } };
  }
  return { rowId: MACHINE_DEFAULT_ROW, reason: { ...base, code: "measured_default" } };
}

/** A size in fixed words, from its id. An id that is not one of the rows has no label. */
export function machineRowLabel(rowId: string): string | undefined {
  const row = rowById(rowId);
  return row === undefined ? undefined : `x86, ${String(row.vcpu)} vCPU, ${String(row.memoryGiB)} GB`;
}

/** The size an EC2 instance type launched as, in the same fixed words (`x86, 2 vCPU, 8 GB`); none for a type that is not one of the rows, never a guess. */
export function machineLabelOfInstanceType(instanceType: unknown): string | undefined {
  const row = MACHINE_SIZE_ROWS.find((candidate) => MACHINE_LAUNCH_TYPES[candidate.id]?.instanceType === instanceType);
  return row === undefined ? undefined : machineRowLabel(row.id);
}

const gb = (mib: number): string => `${(Math.round((mib / 1024) * 10) / 10).toFixed(1)} GB`;
const minutes = (ms: number): string => `${String(Math.max(1, Math.round(ms / 60_000)))} min`;

/** The plain reason a size was chosen. Every sentence is made here from the code and its numbers; nothing else reaches a person. */
export function machineReasonWords(rowId: string, reason: MachineReason): string {
  const size = machineRowLabel(rowId) ?? rowId;
  const runs = reason.runs === undefined ? "recent runs" : `${String(reason.runs)} recent run${reason.runs === 1 ? "" : "s"}`;
  const peak = reason.peakMemoryMiB === undefined ? "" : ` (typical peak ${gb(reason.peakMemoryMiB)})`;
  switch (reason.code) {
    case "admin_override": return `A project admin chose this size (${size}).`;
    case "oom_retry": return `A recent run ran out of memory, so this run gets the next size up (${size}).`;
    case "measured_memory": return `Based on ${runs}${peak}, this project needs more memory than the standard size: ${size}.`;
    case "auto_limit": return `Based on ${runs}${peak}, this project may need more than ${size}, the most Rovara picks by itself. A project admin can choose a larger size.`;
    case "measured_time": return `Based on ${runs}, runs here are long${reason.wallMs === undefined ? "" : ` (typically ${minutes(reason.wallMs)})`} with the CPUs busy, so ${size} should finish sooner.`;
    case "measured_default": return `Based on ${runs}${peak}, the standard size (${size}) is enough.`;
    case "unmeasured_default": return `Not enough measured runs yet, so this project starts on the standard size (${size}).`;
  }
}
