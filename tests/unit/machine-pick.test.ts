// MEASURE: the one place that picks a machine size. Each test is something a person relies on: what size their next task gets and the reason they are told.
import { describe, expect, it } from "vitest";
import {
  MACHINE_AUTO_MAX_ROW, MACHINE_DEFAULT_ROW, MACHINE_LONG_RUN_MS, MACHINE_REASON_CODES, MACHINE_SIZE_ROWS, machineReasonWords, pickMachine, readMachineUse, x86RowOf,
  type MachineRun,
} from "../../packages/contracts/src/index.js";

const run = (peakMemoryMiB: number, extra: Partial<MachineRun["use"]> = {}, rowId?: string): MachineRun => ({ ...(rowId === undefined ? {} : { rowId }), use: { peakMemoryMiB, wallMs: 5 * 60_000, ...extra } });
const runs = (count: number, make: () => MachineRun): MachineRun[] => Array.from({ length: count }, make);

describe("the size a project's next task gets", () => {
  it("a project nobody has measured starts on 2 vCPU / 8 GB and is told it is the standard size", () => {
    expect(pickMachine({})).toEqual({ rowId: "x86_64-2-8", reason: { code: "unmeasured_default", runs: 0 } });
    expect(pickMachine({ runs: runs(2, () => run(30_000)) })).toMatchObject({ rowId: MACHINE_DEFAULT_ROW, reason: { code: "unmeasured_default", runs: 2 } });
  });

  it("after three runs that peaked near 18 GB the next task gets 8 vCPU / 32 GB, with the numbers in the reason", () => {
    const picked = pickMachine({ runs: runs(3, () => run(18_000)) });
    expect(picked).toEqual({ rowId: "x86_64-8-32", reason: { code: "measured_memory", runs: 3, peakMemoryMiB: 18_000, wallMs: 300_000 } });
    expect(machineReasonWords(picked.rowId, picked.reason)).toBe("Based on 3 recent runs (typical peak 17.6 GB), this project needs more memory than the standard size: x86, 8 vCPU, 32 GB.");
  });

  it("small runs keep the standard size (4 GB peaks fit 2 vCPU / 8 GB with headroom), and the reason says it was measured", () => {
    const picked = pickMachine({ runs: runs(5, () => run(4_000)) });
    expect(picked).toMatchObject({ rowId: MACHINE_DEFAULT_ROW, reason: { code: "measured_default", runs: 5 } });
    expect(machineReasonWords(picked.rowId, picked.reason)).toContain("the standard size (x86, 2 vCPU, 8 GB) is enough");
  });

  it("a project whose runs peak near 8 GB moves up from the standard size to 4 vCPU / 16 GB", () => {
    expect(pickMachine({ runs: runs(3, () => run(8_000)) })).toMatchObject({ rowId: "x86_64-4-16", reason: { code: "measured_memory", runs: 3 } });
  });

  it("a project that needs more than Rovara picks by itself stops at 8 vCPU / 32 GB and says an admin can choose larger", () => {
    const picked = pickMachine({ runs: runs(4, () => run(60_000)) });
    expect(picked).toMatchObject({ rowId: MACHINE_AUTO_MAX_ROW, reason: { code: "auto_limit" } });
    expect(machineReasonWords(picked.rowId, picked.reason)).toContain("A project admin can choose a larger size");
  });

  it("a run that ran out of memory gets the next size up at once, and keeps it while that run is recent", () => {
    const killed = run(15_000, { oomKilled: true }, "x86_64-4-16");
    expect(pickMachine({ runs: [run(7_000, { oomKilled: true }, "x86_64-2-8")] })).toMatchObject({ rowId: "x86_64-4-16", reason: { code: "oom_retry" } });
    expect(pickMachine({ runs: [killed] })).toMatchObject({ rowId: "x86_64-8-32", reason: { code: "oom_retry", runs: 1 } });
    // The retry on the bigger machine finished with a small peak: the project does not slide back to the size that ran out.
    expect(pickMachine({ runs: [run(9_000, {}, "x86_64-8-32"), killed, ...runs(3, () => run(3_000))] })).toMatchObject({ rowId: "x86_64-8-32", reason: { code: "oom_retry" } });
  });

  it("an override always wins, even for a size auto-pick never chooses, and old ARM choices read as the x86 size with the same shape", () => {
    expect(pickMachine({ override: "x86_64-32-128", runs: runs(5, () => run(100)) })).toEqual({ rowId: "x86_64-32-128", reason: { code: "admin_override" } });
    expect(pickMachine({ override: "arm64-4-16" }).rowId).toBe("x86_64-4-16");
    expect(pickMachine({ override: "arm64-16-64" }).rowId).toBe("x86_64-16-64");
    expect(pickMachine({ override: "not-a-size" })).toMatchObject({ reason: { code: "unmeasured_default" } });
  });

  it("long runs with busy CPUs move up one size; long runs alone, or busy CPUs alone, do not", () => {
    const long = { wallMs: MACHINE_LONG_RUN_MS };
    expect(pickMachine({ runs: runs(3, () => run(3_000, { ...long, cpuBusyPercent: 95 })) })).toMatchObject({ rowId: "x86_64-4-16", reason: { code: "measured_time" } });
    expect(pickMachine({ runs: runs(3, () => run(3_000, { ...long, cpuBusyPercent: 20 })) }).reason.code).toBe("measured_default");
    expect(pickMachine({ runs: runs(3, () => run(3_000, { ...long })) }).reason.code).toBe("measured_default");
    expect(pickMachine({ runs: runs(3, () => run(3_000, { cpuBusyPercent: 95 })) }).reason.code).toBe("measured_default");
  });

  it("a bigger peak never gives a smaller size, and without an override the size stays between the standard size and the auto limit", () => {
    let last = -1;
    for (let gb = 1; gb <= 80; gb += 1) {
      const rowId = pickMachine({ runs: runs(4, () => run(gb * 1024)) }).rowId;
      const rank = MACHINE_SIZE_ROWS.findIndex((row) => row.id === rowId);
      expect(rank).toBeGreaterThanOrEqual(last);
      expect(["x86_64-2-8", "x86_64-4-16", "x86_64-8-32"]).toContain(rowId);
      last = rank;
    }
  });

  it("every reason code has plain words for its size, with no code or number left unformatted", () => {
    for (const code of MACHINE_REASON_CODES) {
      const words = machineReasonWords("x86_64-8-32", { code, runs: 4, peakMemoryMiB: 20_000, wallMs: 3_900_000 });
      expect(words).toMatch(/^[A-Z].*\.$/u);
      expect(words).not.toMatch(/undefined|NaN|_/u);
    }
  });
});

describe("what a worker reports is read tolerantly", () => {
  it("unknown fields are dropped and a report that does not read is simply not measured", () => {
    expect(readMachineUse({ peakMemoryMiB: 1500, wallMs: 90_000, cpuBusyPercent: 41.5, somethingNew: true })).toEqual({ peakMemoryMiB: 1500, wallMs: 90_000, cpuBusyPercent: 41.5 });
    for (const bad of [undefined, null, "x", {}, { peakMemoryMiB: -1, wallMs: 1 }, { peakMemoryMiB: 1, wallMs: "1" }, { peakMemoryMiB: 2e9, wallMs: 1 }]) expect(readMachineUse(bad)).toBeUndefined();
  });
  it("only x86 rows (or the x86 row an old ARM row stands for) are sizes", () => {
    expect(x86RowOf("arm64-8-32")?.id).toBe("x86_64-8-32");
    expect(x86RowOf("x86_64-2-8")?.id).toBe("x86_64-2-8");
    expect(x86RowOf("toString")).toBeUndefined();
  });
});
