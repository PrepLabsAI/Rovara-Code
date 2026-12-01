// PR-SYNC-3: the pure rules of when Rovara stops fixing a conflict (core/branch-sync/conflict-progress.ts) and the words of the stops.
import { describe, expect, it } from "vitest";
import { CONFLICT_ROUNDS_BACKSTOP, CONFLICT_ROUNDS_MAX, branchConflictStopMessage, isBranchConflictStopReason, isBranchSyncBlockReason } from "@agentx/contracts";
import { decideConflict } from "../../packages/broker/src/core/branch-sync/branch-sync.js";
import { failedChecksStop, parseConflictRuns, repeatedConflictStop, runFilesOf, runsSinceTouch, type ConflictRun } from "../../packages/broker/src/core/branch-sync/conflict-progress.js";

const run = (over: Partial<ConflictRun> = {}): ConflictRun => ({ repositoryId: "app", number: 1, head: "a".repeat(40), files: ["a.ts", "b.ts"], fileCount: 2, at: 1_000, failed: 0, ...over });

describe("the files of a run", () => {
  it("are cleaned, de-duplicated and sorted, with the count of all of them", () => {
    expect(runFilesOf(["b.ts", "a.ts", "a.ts", "c‮.ts"])).toEqual({ files: ["a.ts", "b.ts", "c .ts"], fileCount: 3 });
    expect(runFilesOf(Array.from({ length: 12 }, (_, i) => `f${String(i).padStart(2, "0")}.ts`)).files).toHaveLength(8);
    expect(runFilesOf(Array.from({ length: 12 }, (_, i) => `f${String(i)}.ts`)).fileCount).toBe(12);
  });
});

describe("the runs since a person's touch", () => {
  it("are this pull request's only, and only those after the touch (all of them when no touch is known)", () => {
    const runs = [run({ at: 100 }), run({ at: 300 }), run({ number: 2, at: 400 }), run({ repositoryId: "other", at: 500 })];
    expect(runsSinceTouch(runs, { repositoryId: "app", number: 1 }, 200).map((r) => r.at)).toEqual([300]);
    expect(runsSinceTouch(runs, { repositoryId: "app", number: 1 }, undefined).map((r) => r.at)).toEqual([100, 300]);
  });
});

describe("the same files a third time", () => {
  it("stops when two earlier runs had exactly these files, whatever the order they were reported in", () => {
    expect(repeatedConflictStop([run(), run({ at: 2 })], ["b.ts", "a.ts"])).toEqual({ why: "same_files", files: ["a.ts", "b.ts"] });
  });
  it("goes on for one earlier run, other files, a different number of files, or no files read", () => {
    expect(repeatedConflictStop([run()], ["a.ts", "b.ts"])).toBeUndefined();
    expect(repeatedConflictStop([run(), run()], ["a.ts", "c.ts"])).toBeUndefined();
    expect(repeatedConflictStop([run(), run()], ["a.ts", "b.ts", "c.ts"])).toBeUndefined();
    expect(repeatedConflictStop([run({ files: [], fileCount: 1 }), run({ files: [], fileCount: 1 })], [])).toBeUndefined();
  });
});

describe("a fix that fails the project's checks", () => {
  it("stops at the second failure of the round, not the first", () => {
    expect(failedChecksStop(run({ failed: 1 }))).toBeUndefined();
    expect(failedChecksStop(run({ failed: 2 }))).toEqual({ why: "checks" });
  });
});

describe("the row's runs", () => {
  it("read as far as they are runs; anything else is left out, and the last twelve are kept", () => {
    expect(parseConflictRuns("no")).toEqual([]);
    expect(parseConflictRuns([run(), null, { repositoryId: "app" }, { ...run(), at: -1 }, { ...run(), files: "x" }])).toEqual([run()]);
    expect(parseConflictRuns(Array.from({ length: 20 }, (_, i) => run({ at: i }))).map((r) => r.at)).toEqual(Array.from({ length: 12 }, (_, i) => i + 8));
  });
});

describe("the words and the backstop", () => {
  it("are all conflict stops of the merge wait, and the rounds are only a backstop of 6 (the stored count keeps its old range of 2)", () => {
    expect(CONFLICT_ROUNDS_MAX).toBe(2);
    expect(CONFLICT_ROUNDS_BACKSTOP).toBe(6);
    for (const why of ["rounds", "same_files", "checks", "unreadable"] as const) {
      const text = branchConflictStopMessage("main", why, ["a.ts", "b.ts"]);
      expect(isBranchConflictStopReason(text)).toBe(true);
      expect(isBranchSyncBlockReason(text)).toBe(true);
      expect(text.endsWith("Resolve it on GitHub or close the task.")).toBe(true);
    }
    expect(branchConflictStopMessage("main")).toBe("The branch still conflicts with main after 6 tries. Resolve it on GitHub or close the task.");
    expect(branchConflictStopMessage("main", "same_files", ["a.ts", "b.ts"])).toBe("The branch still conflicts with main in the same files (a.ts, b.ts) after Rovara fixed it twice. Resolve it on GitHub or close the task.");
    expect(branchConflictStopMessage("main", "checks")).toBe("The branch still conflicts with main: Rovara's fix failed the project's checks twice. Resolve it on GitHub or close the task.");
    expect(branchConflictStopMessage("", "checks")).toContain("the base branch");
    expect(branchConflictStopMessage("main", "unreadable")).toBe("The branch still conflicts with main: Rovara can't check whether its fixes are making progress, so it stopped. Resolve it on GitHub or close the task.");
  });
  it("stop only at the backstop: the rounds begun so far (from the tracking row) decide, not the stored count", () => {
    const decide = (roundsBegun?: number | "unreadable") => decideConflict({ item: { branch: "conflicted", syncs: { day: "2026-11-30", count: 0 }, headSha: "a".repeat(40) }, workflow: {}, autonomy: "prepare", now: Date.parse("2026-11-30T12:00:00Z"), ...(roundsBegun === undefined ? {} : { roundsBegun }) });
    expect(decide()).toBe("sync");
    expect(decide(2)).toBe("sync");
    expect(decide(CONFLICT_ROUNDS_BACKSTOP - 1)).toBe("sync");
    expect(decide(CONFLICT_ROUNDS_BACKSTOP)).toBe("stop");
    // A history that could not be read is never "no rounds so far".
    expect(decide("unreadable")).toBe("stop");
  });
});
