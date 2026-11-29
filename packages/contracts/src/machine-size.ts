export const MACHINE_MEMORY_HEADROOM = 1.5;
/** Bounds for measured facts, not machine capacity or the existing round budget. */
export const MAX_PEAK_MEMORY_MIB = 1_048_576;
export const MAX_SUITE_MS = 7 * 24 * 60 * 60 * 1000;
export type MachineChip = "arm64" | "x86_64";
export interface MachineSizeRow { readonly id: string; readonly chip: MachineChip; readonly vcpu: number; readonly memoryGiB: number }
export const MACHINE_SIZE_ROWS: readonly MachineSizeRow[] = [
  { id: "arm64-2-8", chip: "arm64", vcpu: 2, memoryGiB: 8 },
  { id: "arm64-4-16", chip: "arm64", vcpu: 4, memoryGiB: 16 },
  { id: "arm64-8-32", chip: "arm64", vcpu: 8, memoryGiB: 32 },
  { id: "arm64-16-64", chip: "arm64", vcpu: 16, memoryGiB: 64 },
  { id: "arm64-32-128", chip: "arm64", vcpu: 32, memoryGiB: 128 },
  { id: "x86_64-2-8", chip: "x86_64", vcpu: 2, memoryGiB: 8 },
  { id: "x86_64-4-16", chip: "x86_64", vcpu: 4, memoryGiB: 16 },
  { id: "x86_64-8-32", chip: "x86_64", vcpu: 8, memoryGiB: 32 },
  { id: "x86_64-16-64", chip: "x86_64", vcpu: 16, memoryGiB: 64 },
  { id: "x86_64-32-128", chip: "x86_64", vcpu: 32, memoryGiB: 128 },
];
export function validPeakMemory(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_PEAK_MEMORY_MIB;
}
