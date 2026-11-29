// MEASURE: what one run uses of its machine, read from the machine itself. Started when a preparation or a task begins and stopped when it ends; the result goes to the broker beside the run's result
// (`machineUse`), where it feeds the machine-size pick. It reads three Linux files and nothing else, runs no command, and never fails or slows the run: a file it cannot read is a field it leaves out.
//
//   memory   /proc/meminfo, MemTotal minus MemAvailable, sampled every few seconds and at both ends: the whole machine's use (the OS, the worker and every container), because that is what the size must hold.
//            Not a cgroup's `memory.peak`, which counts file cache the kernel gives back and so over-sizes every machine.
//   cpu      /proc/stat, the busy share of all CPU time between start and stop (idle and waiting for disk count as not busy).
//   killed   /proc/vmstat `oom_kill`, which grows when the kernel kills a process for memory: any growth during the run is reported.
// Without /proc/meminfo (not Linux) there is no memory reading and so no report at all: "not measured" is the absence of `machineUse`, never a made-up number.
import { readFile } from "node:fs/promises";
import { readMachineUse, type MachineUse } from "@agentx/contracts";

export interface MachineMeter { stop(): Promise<MachineUse | undefined> }

export interface MachineMeterPorts {
  /** The text of a file, or a rejection when it cannot be read. */
  read(path: string): Promise<string>;
  now(): number;
  /** Calls `fn` now and then until the returned stop is called. */
  every(ms: number, fn: () => void): () => void;
}

export const MACHINE_METER_SAMPLE_MS = 3_000;

const realPorts: MachineMeterPorts = {
  read: (path) => readFile(path, "utf8"),
  now: () => Date.now(),
  every(ms, fn) { const timer = setInterval(fn, ms); timer.unref(); return () => clearInterval(timer); },
};

/** Used memory in MiB from /proc/meminfo text: MemTotal minus MemAvailable. Undefined when either line is missing or unreadable. */
export function usedMemoryMiB(meminfo: string): number | undefined {
  const kb = (name: string): number | undefined => {
    const match = new RegExp(`^${name}:\\s+(\\d+)\\s+kB`, "mu").exec(meminfo);
    return match === null ? undefined : Number(match[1]);
  };
  const total = kb("MemTotal");
  const available = kb("MemAvailable");
  return total === undefined || available === undefined || available > total ? undefined : (total - available) / 1024;
}

/** Busy and total jiffies from the first (aggregate) line of /proc/stat. */
export function cpuJiffies(stat: string): { busy: number; total: number } | undefined {
  const line = /^cpu\s+(.+)$/mu.exec(stat)?.[1];
  const fields = line?.trim().split(/\s+/u).slice(0, 8).map(Number);
  if (fields === undefined || fields.length < 4 || fields.some((value) => !Number.isFinite(value))) return undefined;
  const total = fields.reduce((sum, value) => sum + value, 0);
  const idle = (fields[3] ?? 0) + (fields[4] ?? 0);
  return { busy: total - idle, total };
}

/** The kernel's count of processes killed for memory, from /proc/vmstat text. */
export function oomKillCount(vmstat: string): number | undefined {
  const match = /^oom_kill\s+(\d+)$/mu.exec(vmstat);
  return match === null ? undefined : Number(match[1]);
}

export function startMachineMeter(ports: MachineMeterPorts = realPorts): MachineMeter {
  const startedAt = ports.now();
  let peak: number | undefined;
  let firstCpu: { busy: number; total: number } | undefined;
  let firstOom: number | undefined;
  const sampleMemory = async (): Promise<void> => {
    const used = usedMemoryMiB(await ports.read("/proc/meminfo").catch(() => ""));
    if (used !== undefined && (peak === undefined || used > peak)) peak = used;
  };
  const begin = (async () => {
    await sampleMemory();
    firstCpu = cpuJiffies(await ports.read("/proc/stat").catch(() => ""));
    firstOom = oomKillCount(await ports.read("/proc/vmstat").catch(() => ""));
  })();
  const stopSampling = ports.every(MACHINE_METER_SAMPLE_MS, () => { void sampleMemory(); });
  return {
    async stop() {
      stopSampling();
      await begin;
      await sampleMemory();
      const wallMs = Math.max(0, Math.round(ports.now() - startedAt));
      const lastCpu = cpuJiffies(await ports.read("/proc/stat").catch(() => ""));
      const lastOom = oomKillCount(await ports.read("/proc/vmstat").catch(() => ""));
      if (peak === undefined) return undefined;
      const cpuTotal = firstCpu === undefined || lastCpu === undefined ? 0 : lastCpu.total - firstCpu.total;
      const cpuBusyPercent = firstCpu === undefined || lastCpu === undefined || cpuTotal <= 0 ? undefined : Math.min(100, Math.max(0, ((lastCpu.busy - firstCpu.busy) / cpuTotal) * 100));
      return readMachineUse({
        peakMemoryMiB: Math.round(peak), wallMs,
        ...(cpuBusyPercent === undefined ? {} : { cpuBusyPercent: Math.round(cpuBusyPercent * 10) / 10 }),
        ...(firstOom !== undefined && lastOom !== undefined && lastOom > firstOom ? { oomKilled: true } : {}),
      });
    },
  };
}
