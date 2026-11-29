// MEASURE: what the worker reports about a run is read from the machine, and a machine that cannot be read reports nothing rather than a made-up number.
import { describe, expect, it } from "vitest";
import { cpuJiffies, oomKillCount, startMachineMeter, usedMemoryMiB, type MachineMeterPorts } from "../../packages/worker/src/machine-meter.js";

const meminfo = (totalMiB: number, availableMiB: number) => `MemTotal:       ${String(totalMiB * 1024)} kB\nMemFree:           1024 kB\nMemAvailable:   ${String(availableMiB * 1024)} kB\nBuffers: 1 kB\n`;
const stat = (busy: number, idle: number) => `cpu  ${String(busy)} 0 0 ${String(idle)} 0 0 0 0 0 0\ncpu0 1 0 0 1 0 0 0 0 0 0\n`;

/** A machine whose files change as the test says, and a clock and sampler the test drives. */
function machine() {
  const files: Record<string, string | undefined> = { "/proc/meminfo": meminfo(16_384, 15_000), "/proc/stat": stat(100, 900), "/proc/vmstat": "pgfault 5\noom_kill 0\n" };
  let now = 1_000_000;
  let tick: (() => void) | undefined;
  const ports: MachineMeterPorts = {
    read: async (path) => { const text = files[path]; if (text === undefined) throw new Error("ENOENT"); return text; },
    now: () => now,
    every: (_ms, fn) => { tick = fn; return () => { tick = undefined; }; },
  };
  return { files, ports, advance: (ms: number) => { now += ms; }, sample: async () => { tick?.(); await new Promise((r) => setTimeout(r, 0)); } };
}

describe("what a run used of its machine", () => {
  it("reports the most memory in use during the run (the whole machine), the run time, how busy the CPUs were and no kill", async () => {
    const m = machine();
    const meter = startMachineMeter(m.ports);
    m.advance(60_000); m.files["/proc/meminfo"] = meminfo(16_384, 4_384); await m.sample();   // 12 000 MiB in use
    m.advance(60_000); m.files["/proc/meminfo"] = meminfo(16_384, 9_384);                    // back down to 7 000
    m.files["/proc/stat"] = stat(100 + 750, 900 + 250);
    expect(await meter.stop()).toEqual({ peakMemoryMiB: 12_000, wallMs: 120_000, cpuBusyPercent: 75 });
  });

  it("says so when the kernel killed something for memory during the run", async () => {
    const m = machine();
    const meter = startMachineMeter(m.ports);
    await m.sample();
    m.files["/proc/vmstat"] = "oom_kill 2\n";
    expect(await meter.stop()).toMatchObject({ oomKilled: true });
  });

  it("a machine whose memory cannot be read reports nothing at all; a missing CPU or kill count only leaves that field out", async () => {
    const noMemory = machine(); delete noMemory.files["/proc/meminfo"];
    expect(await startMachineMeter(noMemory.ports).stop()).toBeUndefined();
    const m = machine(); delete m.files["/proc/stat"]; delete m.files["/proc/vmstat"];
    const use = await startMachineMeter(m.ports).stop();
    expect(use).toEqual({ peakMemoryMiB: 1_384, wallMs: 0 });
  });
});

describe("reading the machine's files", () => {
  it("used memory is total minus available, in MiB; a file without both lines is unreadable", () => {
    expect(usedMemoryMiB(meminfo(8_192, 2_048))).toBe(6_144);
    expect(usedMemoryMiB("MemTotal: 100 kB\n")).toBeUndefined();
    expect(usedMemoryMiB(meminfo(100, 200))).toBeUndefined();
  });
  it("CPU time counts idle and waiting-for-disk as not busy", () => {
    expect(cpuJiffies("cpu  10 0 10 70 10 0 0 0 0 0\n")).toEqual({ busy: 20, total: 100 });
    expect(cpuJiffies("nothing")).toBeUndefined();
  });
  it("the kill count is the kernel's oom_kill line", () => {
    expect(oomKillCount("a 1\noom_kill 3\nb 2\n")).toBe(3);
    expect(oomKillCount("a 1\n")).toBeUndefined();
  });
});
