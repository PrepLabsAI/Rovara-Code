// ONE-PROOF-PATH-DESIGN-1213, step P2: the runners' own reports in the proof pack. The contract (`proof-reports.ts`), the pack the worker writes (`proof-pack.ts`: bounded, validated against its schema) and the broker's read of it
// (the broker ignores what it does not know, and a pack with reports is still a pack). P2 records only: nothing here, or anywhere, reads a report into a verdict.
import { describe, expect, it } from "vitest";
import {
  COMMAND_RUN_TESTS_MAX, COMMAND_RUNS_MAX, CommandRunSchema, PROOF_PACK_MAX_BYTES, ProofPackV3Schema, readCommandRuns, totalsOf, type CommandRun, type TestResult,
} from "../../../packages/contracts/src/index.js";
import { readProofPack } from "../../../packages/broker/src/core/proof/proof-ledger.js";
import { buildProofPackV3, fitCommandRuns, saveProofPackV3 } from "../../../packages/worker/src/proof-pack.js";

const DIGEST = "c".repeat(64);
const readRun = (checkId: string, side: CommandRun["side"], tests: TestResult[], over: Partial<Extract<CommandRun["report"], { state: "read" }>> = {}): CommandRun => ({
  checkId, side, exitCode: tests.some((test) => test.status === "failed") ? 1 : 0,
  report: { state: "read", kind: "junit", source: "rovara_flag", totals: totalsOf(tests), tests, truncated: false, digest: "a".repeat(64), ...over },
});
const noneRun = (checkId: string, reason: "flag_refused" | "not_written"): CommandRun => ({ checkId, side: "head", exitCode: 1, report: { state: "none", reason } });
const facts = (commandRuns?: readonly CommandRun[]) => ({ candidateDigest: DIGEST, checks: [], browser: { attempted: false }, stopped: false, ...(commandRuns === undefined ? {} : { commandRuns }) });

describe("the contract", () => {
  it("a read report holds totals, tests with a valid id and a status, and a digest; a missing one holds only a fixed reason", () => {
    const ok = readRun("readiness:0", "head", [{ id: "tests/a.py::t", status: "passed" }, { id: "tests/a.py::u", status: "failed", message: "boom" }]);
    expect(CommandRunSchema.safeParse(ok).success).toBe(true);
    expect(CommandRunSchema.safeParse(noneRun("readiness:0", "flag_refused")).success).toBe(true);
    // Strict: no extra field rides in; an unknown reason, status, side or kind is no row; an id with a hidden character is not a test id.
    expect(CommandRunSchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
    expect(CommandRunSchema.safeParse({ ...ok, side: "base" }).success).toBe(false);
    expect(CommandRunSchema.safeParse({ checkId: "c", side: "head", exitCode: 1, report: { state: "none", reason: "the runner printed this" } }).success).toBe(false);
    expect(CommandRunSchema.safeParse(readRun("c", "head", [{ id: "a\u202Eb", status: "passed" }])).success).toBe(false);
    expect(CommandRunSchema.safeParse(readRun("c", "head", [{ id: "a", status: "passed", message: "x".repeat(301) }])).success).toBe(false);
    expect(CommandRunSchema.safeParse(readRun("c", "head", [], { digest: "not a digest" })).success).toBe(false);
  });
  it("is read row by row: a row that does not fit is dropped, a repeated check and side keeps its first, anything that is not a list is no runs", () => {
    const first = readRun("readiness:0", "head", [{ id: "a", status: "passed" }]);
    const again = readRun("readiness:0", "head", [{ id: "b", status: "failed" }]);
    const other = readRun("readiness:0", "base_control", [{ id: "a", status: "passed" }]);
    expect(readCommandRuns([first, { nonsense: true }, again, other, null, "x"])).toEqual([first, other]);
    expect(readCommandRuns("junk")).toEqual([]);
    expect(readCommandRuns(undefined)).toEqual([]);
    expect(readCommandRuns(Array.from({ length: COMMAND_RUNS_MAX + 50 }, (_, index) => readRun(`readiness:${String(index)}`, "head", [])))).toHaveLength(COMMAND_RUNS_MAX);
  });
});

describe("the pack the worker writes", () => {
  it("carries the runs when there are some, and nothing new when there are none (the pack of an older run is unchanged)", () => {
    const run = readRun("readiness:0", "head", [{ id: "tests/a.py::t", status: "passed" }]);
    const pack = buildProofPackV3(facts([run, noneRun("readiness:1", "not_written")]));
    expect(pack.commandRuns).toEqual([run, noneRun("readiness:1", "not_written")]);
    expect(ProofPackV3Schema.safeParse(pack).success).toBe(true);
    expect(buildProofPackV3(facts()).commandRuns).toBeUndefined();
    expect("commandRuns" in buildProofPackV3(facts([]))).toBe(false);
  });
  it("fits the size cap: the passed tests go first, then skipped, failed and errored; the totals stay and the report says it was cut", () => {
    const tests: TestResult[] = [
      ...Array.from({ length: 3_000 }, (_, index): TestResult => ({ id: `tests/very/long/path/to/a/test/file_${String(index)}.py::TestClass::test_something_long_${String(index)}`, status: "passed" })),
      { id: "tests/b.py::skip", status: "skipped" }, { id: "tests/b.py::bad", status: "failed", message: "boom" }, { id: "tests/b.py::err", status: "error", message: "load" },
    ];
    const run = readRun("readiness:0", "head", tests);
    expect(Buffer.byteLength(JSON.stringify([run]))).toBeGreaterThan(PROOF_PACK_MAX_BYTES - 64 * 1024);
    const [fitted] = fitCommandRuns([run]);
    const report = fitted!.report;
    expect(report.state).toBe("read");
    if (report.state !== "read") return;
    expect(report.truncated).toBe(true);
    expect(report.totals).toEqual(totalsOf(tests));
    expect(report.tests.map((test) => test.status)).toEqual(["skipped", "failed", "error"]);
    expect(Buffer.byteLength(JSON.stringify(buildProofPackV3(facts([run]))))).toBeLessThan(PROOF_PACK_MAX_BYTES);
    // Small runs are not touched.
    const small = readRun("readiness:1", "head", [{ id: "a", status: "passed" }]);
    expect(fitCommandRuns([small])).toEqual([small]);
    expect(COMMAND_RUN_TESTS_MAX).toBeGreaterThan(3_000);
  });
  it("is saved as one file that still fits its schema; the broker reads a pack that carries runs and keeps reading its ledger (it ignores what it does not know)", async () => {
    const saved: Array<{ name: string; content: string }> = [];
    await saveProofPackV3(facts([readRun("readiness:0", "head", [{ id: "a", status: "passed" }])]), { sink: async (artifact) => { saved.push(artifact); }, progress: async () => undefined });
    expect(saved).toHaveLength(1);
    const content = JSON.parse(saved[0]!.content) as { commandRuns: unknown[] };
    expect(content.commandRuns).toHaveLength(1);
    expect(readProofPack(saved[0]!.content, DIGEST)).toEqual({ rows: [], roundClean: undefined });
    expect(readCommandRuns(content.commandRuns)).toHaveLength(1);
  });
  it("a run the writer cannot fit to its schema is only a progress line, as before (an id with a hidden character cannot ride in)", async () => {
    const progress: string[] = [];
    const bad = { ...readRun("readiness:0", "head", []), report: { state: "read", kind: "junit", source: "rovara_flag", totals: { passed: 1, failed: 0, skipped: 0, error: 0 }, tests: [{ id: "a\u202Eb", status: "passed" }], truncated: false, digest: "a".repeat(64) } } as unknown as CommandRun;
    const saved: unknown[] = [];
    await saveProofPackV3(facts([bad]), { sink: async (artifact) => { saved.push(artifact); }, progress: async (message) => { progress.push(message); } });
    expect(saved).toEqual([]);
    expect(progress).toHaveLength(1);
  });
});
