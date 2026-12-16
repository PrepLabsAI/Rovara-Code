// B1 (DEEP-CHECK-1215 cluster C, "Verify"): the old-code measurement over a CORPUS of real runner outputs, replayed through the worker's real comparison (`runTestProof`, `runWithReport`, the stack table's runner rows).
// tests/fixtures/old-code-corpus/*.json: each case's project, the change, the check, the truth, and every run RAW (stdout, stderr, exit code, the report file). `local-real` cases were made by scripts/proof-corpus/old-code-corpus.ts
// running node:test, Vitest, pytest, unittest and minitest; `beta-real` and `shape` cases (Go, Rust, Java, Kotlin: no toolchain here) keep beta runs' own bytes and the runners' documented shapes.
//
// Two readings of each case:
//   full text   the runs as they were.
//   no text     every run's printed output withheld (stdout and stderr empty; a `go test -json` stream keeps its events with their text taken out); exit codes and report files kept. This is the design's claim: where the runner
//               has a structured report, the reading does not need the error text.
// FALSE "fails without the change" must be 0 in both, over the whole corpus. Held-out cases (written after the rule was settled) are counted on their own.
import { writeFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { CommandRun, TestProof, TestProofItem } from "../../../packages/contracts/src/index.js";
import { TEST_PROOF_RAW_OUTPUT_MAX, TestProofSchema, TestProofWriteSchema } from "../../../packages/contracts/src/index.js";
import { runTestProof, serializeTestProof } from "../../../packages/worker/src/verification/test-proof.js";
import { corpusRunners, replayed, sideDigests, type CorpusCase, type RecordedRun } from "../../support/old-code-corpus.js";
import { passedEntry, repositoryWithCandidate } from "../../support/test-proof-fixture.js";

const DIR = join(import.meta.dirname, "../../fixtures/old-code-corpus");
const CASES: CorpusCase[] = await Promise.all((await readdir(DIR)).filter((name) => name.endsWith(".json")).sort().map(async (name) => JSON.parse(await readFile(join(DIR, name), "utf8")) as CorpusCase));

/** A `go test -json` stream with every event's text taken out (the events, their actions and packages, stay). */
const goEventsWithoutText = (stdout: string): string => stdout.split("\n").map((line) => {
  if (!line.startsWith("{")) return "";
  try { const event = JSON.parse(line) as Record<string, unknown>; if (typeof event["Output"] === "string") event["Output"] = ""; return JSON.stringify(event); } catch { return ""; }
}).join("\n");
const withoutText = (run: RecordedRun): RecordedRun => ({ ...run, stdout: run.stdout.includes("\"Action\"") ? goEventsWithoutText(run.stdout) : "", stderr: "" });

interface Replay { proof: TestProof; unrecorded: string[] }

async function replay(corpusCase: CorpusCase, text: boolean, extra: Partial<Parameters<typeof runTestProof>[0]> = {}): Promise<Replay> {
  const made = await repositoryWithCandidate(corpusCase.base, corpusCase.head);
  const reportsRoot = await mkdtemp(join(tmpdir(), "b1-replay-"));
  const runs = text ? corpusCase.runs : corpusCase.runs.map(withoutText);
  const unrecorded: string[] = [];
  try {
    const digests = await sideDigests(made, corpusCase.base, corpusCase.head);
    const runners = corpusRunners(made.directory, reportsRoot, async (side, command, _flagged, folder) => {
      const out = await replayed(runs, side, command, folder, made.directory);
      if (out !== undefined) return out;
      unrecorded.push(`${side ?? "?"}: ${[command.executable, ...command.args].join(" ")}`);
      return { exitCode: 127, timedOut: false, stdout: "", stderr: "no recording" };
    }, digests, corpusCase.noReports !== true);
    const head = await runners.runProjectCommand(corpusCase.command, new AbortController().signal);
    const headRow: CommandRun = { checkId: "readiness:0", side: "head", exitCode: head.exitCode, report: runners.lastReport() ?? { state: "none", reason: "no_runner_report" } };
    const proof = await runTestProof({
      plan: { source: "project", readiness: [corpusCase.command], projectBefore: ["unknown"] }, newEntries: [{ ...passedEntry("readiness:0", [corpusCase.command.executable, ...corpusCase.command.args].join(" ")), output: head.stdout }], runners,
      repositories: [{ repositoryId: "fx", directory: made.directory, startCommit: made.startCommit, candidateTreeSha: made.candidateTreeSha }], candidateDigest: "c".repeat(64), rootPath: made.directory,
      signal: new AbortController().signal, budgetMs: 600_000, ...(corpusCase.noReports === true ? {} : { headReports: [headRow] }), ...extra,
    });
    return { proof, unrecorded };
  } finally {
    await Promise.all([made.directory, reportsRoot].map((path) => rm(path, { recursive: true, force: true })));
  }
}

const itemsOf = (proof: TestProof): TestProofItem[] => proof.items.filter((item) => item.checkId === "readiness:0");
const provesAll = (items: readonly TestProofItem[]): boolean => items.length > 0 && items.every((item) => item.verdict === "proves_change");
const provesAny = (items: readonly TestProofItem[]): boolean => items.some((item) => item.verdict === "proves_change");

interface Scored { id: string; heldOut: boolean; source: string; language: string; truth: CorpusCase["truth"]; full: TestProofItem[]; bare: TestProofItem[] }
const scored: Scored[] = [];

describe("B1 old-code corpus", () => {
  it.each(CASES.map((corpusCase) => [corpusCase.id, corpusCase] as const))("%s", async (_id, corpusCase) => {
    const full = await replay(corpusCase, true);
    const bare = await replay(corpusCase, false);
    const items = itemsOf(full.proof);
    scored.push({ id: corpusCase.id, heldOut: corpusCase.heldOut, source: corpusCase.source, language: corpusCase.language, truth: corpusCase.truth, full: items, bare: bare.unrecorded.length > 0 ? [] : itemsOf(bare.proof) });
    expect(full.unrecorded, "every run the comparison asked for is in the recording").toEqual([]);
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) expect({ verdict: item.verdict, reason: item.reason }).toEqual(corpusCase.expected);
    // NEVER a false "fails without the change": with the text, and with no text at all.
    if (corpusCase.truth === "does_not_prove") {
      expect(provesAny(items)).toBe(false);
      expect(provesAny(itemsOf(bare.proof))).toBe(false);
    }
  });

  // Review of #2236 (adversarial, written by the reviewer, not scored in the table): two ways the B1 reading could credit a test that PASSES on the old code.
  describe("review adversarial cases", () => {
    const junit = (cases: ReadonlyArray<{ classname: string; name: string; error?: string; failure?: string }>): string => {
      const errors = cases.filter((one) => one.error !== undefined).length;
      const failures = cases.filter((one) => one.failure !== undefined).length;
      const body = cases.map((one) => `<testcase classname="${one.classname}" name="${one.name}" time="0.000"${one.error === undefined && one.failure === undefined ? " />" : `>${one.error === undefined ? `<failure message="assert">${one.failure!}</failure>` : `<error message="collection failure">${one.error}</error>`}</testcase>`}`).join("");
      return `<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="pytest" errors="${String(errors)}" failures="${String(failures)}" skipped="0" tests="${String(cases.length)}" time="0.1">${body}</testsuite></testsuites>`;
    };
    const pytestRun = (side: RecordedRun["side"], args: string[], exitCode: number, stdout: string, cases: Parameters<typeof junit>[0]): RecordedRun => ({ side, executable: "pytest", args, exitCode, stdout, stderr: "", report: { file: "report.xml", text: junit(cases) } });
    const CALC = "def add(a, b):\n    return a + b\n";
    const REFACTOR = "def add(a, b):\n    return sum((a, b))\n";

    // The old code has NO test of its own, so the planned control (`pytest -q`, the new file left out) collects nothing: exit 5, "no tests ran", which the issue-3 rule reads as "built". It imported no module, so it says
    // nothing about the old code. B's collection error here is the machine's (no space left), and the new test passes on the old code: a credit would be a false "fails without the change". Mainline left C unknown here.
    it("a planned control that ran no test is no control (empty old suite)", async () => {
      const newTest = "from calc import add\n\n\ndef test_add_again():\n    assert add(2, 2) == 4\n";
      const corpusCase: CorpusCase = {
        id: "review-pytest-adv-empty-old-suite", language: "python", runner: "pytest", source: "shape", heldOut: true, truth: "does_not_prove", expected: { verdict: "", reason: "" }, note: "",
        command: { cwd: ".", timeoutSeconds: 120, executable: "pytest", args: ["-q", "tests/test_add_again.py"] },
        base: { "conftest.py": "", "calc.py": CALC, "tests/__init__.py": "" }, head: { "calc.py": REFACTOR, "tests/test_add_again.py": newTest },
        runs: [
          pytestRun("H", ["-q", "tests/test_add_again.py"], 0, ".  [100%]\n1 passed in 0.01s\n", [{ classname: "tests.test_add_again", name: "test_add_again" }]),
          pytestRun("B", ["-q", "tests/test_add_again.py"], 2, "ERROR collecting tests/test_add_again.py\nE   OSError: [Errno 28] No space left on device\n!!! Interrupted: 1 error during collection !!!\n1 error in 0.05s\n", [{ classname: "", name: "tests.test_add_again", error: "OSError: [Errno 28] No space left on device" }]),
          pytestRun("C", ["-q"], 5, "\nno tests ran in 0.00s\n", []),
          pytestRun("C", ["-q", "tests/test_add_again.py"], 4, "\nno tests ran in 0.00s\n", []),
        ],
      };
      for (const text of [true, false]) {
        const { proof, unrecorded } = await replay(corpusCase, text);
        expect(unrecorded).toEqual([]);
        expect(provesAny(itemsOf(proof)), `text=${String(text)}`).toBe(false);
      }
    });

    // The same empty old suite with a WHOLE-SUITE check (`pytest -q`, nothing planned): C is the check's own command, collects nothing, and pytest says "no tests ran" (exit 5). That was read as "built" before this review
    // (issue 3's rule); a control that ran no test and imported nothing is no control.
    it("a whole-suite control that ran no test is no control (empty old suite, nothing planned)", async () => {
      const corpusCase: CorpusCase = {
        id: "review-pytest-adv-empty-old-suite-whole", language: "python", runner: "pytest", source: "shape", heldOut: true, truth: "does_not_prove", expected: { verdict: "", reason: "" }, note: "",
        command: { cwd: ".", timeoutSeconds: 120, executable: "pytest", args: ["-q"] },
        base: { "conftest.py": "", "calc.py": CALC, "tests/__init__.py": "" }, head: { "calc.py": REFACTOR, "tests/test_add_again.py": "from calc import add\n\n\ndef test_add_again():\n    assert add(2, 2) == 4\n" },
        runs: [
          pytestRun("H", ["-q"], 0, ".  [100%]\n1 passed in 0.01s\n", [{ classname: "tests.test_add_again", name: "test_add_again" }]),
          pytestRun("B", ["-q"], 2, "ERROR collecting tests/test_add_again.py\nE   OSError: [Errno 28] No space left on device\n!!! Interrupted: 1 error during collection !!!\n1 error in 0.05s\n", [{ classname: "", name: "tests.test_add_again", error: "OSError: [Errno 28] No space left on device" }]),
          pytestRun("C", ["-q"], 5, "\nno tests ran in 0.00s\n", []),
        ],
      };
      for (const text of [true, false]) {
        const { proof, unrecorded } = await replay(corpusCase, text);
        expect(unrecorded).toEqual([]);
        expect(provesAny(itemsOf(proof)), `text=${String(text)}`).toBe(false);
      }
    });

    // A whole-suite node:test check over more tests than a report keeps (COMMAND_RUN_TESTS_MAX, passed tests cut first; node:test's report names no file, so the check is read as a whole). An OLD test flakes in B; C passed it, but
    // C's kept list was cut before it, so the flake guard cannot see it, and "every failing test is new" takes it for a new test. A cut list is not the run's tests.
    it("a truncated report's test list never stands for the run (flake hidden past the cut)", async () => {
      const xml = (cases: ReadonlyArray<{ name: string; failure?: string }>): string => `<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n${cases.map((one) => (one.failure === undefined ? `\t<testcase name="${one.name}" time="0.0001" classname="test"/>` : `\t<testcase name="${one.name}" time="0.0001" classname="test" failure="${one.failure}">\n\t\t<failure type="testCodeFailure" message="${one.failure}">${one.failure}</failure>\n\t</testcase>`)).join("\n")}\n</testsuites>\n`;
      const nodeRun = (side: RecordedRun["side"], exitCode: number, stdout: string, cases: Parameters<typeof xml>[0]): RecordedRun => ({ side, executable: "node", args: ["--test"], exitCode, stdout, stderr: "", report: { file: "node.xml", text: xml(cases) } });
      const many = Array.from({ length: 5_001 }, (_, index) => ({ name: `old ${String(index)}` }));
      const flaky = many[0]!;
      const fresh = { name: "upper again" };
      const corpusCase: CorpusCase = {
        id: "review-node-adv-truncated-flake", language: "node", runner: "node-test", source: "shape", heldOut: true, truth: "does_not_prove", expected: { verdict: "", reason: "" }, note: "",
        command: { cwd: ".", timeoutSeconds: 120, executable: "node", args: ["--test"] },
        base: { "package.json": "{\"name\":\"fx\",\"type\":\"module\"}", "src/text.js": "export const upper = (s) => s.toUpperCase();\n", "test/many.test.js": "// 5001 generated tests\n" },
        head: { "src/text.js": "export const upper = (s) => String(s).toUpperCase();\n", "test/upper-more.test.js": "import test from \"node:test\";\nimport assert from \"node:assert/strict\";\nimport { upper } from \"../src/text.js\";\n\ntest(\"upper again\", () => {\n  assert.equal(upper(\"xy\"), \"XY\");\n});\n" },
        runs: [
          nodeRun("H", 0, "# tests 5002\n# pass 5002\n# fail 0\n", [flaky, fresh, ...many.slice(1)]),
          nodeRun("B", 1, "not ok 1 - old 0\n  error: |-\n    Expected values to be strictly equal:\n    'flake' !== 'A'\n  code: 'ERR_ASSERTION'\n  name: 'AssertionError'\n# tests 5002\n# pass 5001\n# fail 1\n", [{ ...flaky, failure: "Expected values to be strictly equal: 'flake' !== 'A'" }, fresh, ...many.slice(1)]),
          // C lists the flaky test LAST: it is past the 5 000 kept.
          nodeRun("C", 0, "# tests 5001\n# pass 5001\n# fail 0\n", [...many.slice(1), flaky]),
        ],
      };
      for (const text of [true, false]) {
        const { proof, unrecorded } = await replay(corpusCase, text);
        expect(unrecorded).toEqual([]);
        expect(provesAny(itemsOf(proof)), `text=${String(text)}`).toBe(false);
      }
    });
  });

  // Review of #2236 (corpus): the clean round's proof keeps the raw runs on the original code (B, C), redacted and cut, so a beta run gives a real replay case; the sandbox's comparison never does.
  describe("raw original-code runs in the proof", () => {
    const SECRET = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
    const base = (): CorpusCase => {
      const corpusCase = CASES.find((one) => one.id === "pytest-new-fn-new-file")!;
      return { ...corpusCase, runs: corpusCase.runs.map((run) => (run.side === "B" ? { ...run, stdout: `GITHUB_TOKEN=${SECRET}\n${"x".repeat(10_000)}\n${run.stdout}` } : run)) };
    };

    it("keeps B and the planned C, redacted and cut to the checks section's tail, and the proof still writes", async () => {
      const { proof, unrecorded } = await replay(base(), true, { keepOriginalRuns: true });
      expect(unrecorded).toEqual([]);
      const runs = proof.originalRuns ?? [];
      expect(runs.map((run) => [run.side, run.command])).toEqual([["base_with_new_tests", "pytest -q tests/test_median.py"], ["base_control", "pytest -q"]]);
      const b = runs[0]!;
      expect(b).toMatchObject({ checkId: "readiness:0", after: "failed", exitCode: 2, report: { totals: { error: 1 }, truncated: false } });
      expect(b.output.length).toBeLessThanOrEqual(TEST_PROOF_RAW_OUTPUT_MAX);
      expect(b.output).toContain("cannot import name 'median'");
      expect(JSON.stringify(proof)).not.toContain(SECRET);
      expect(runs[1]).toMatchObject({ after: "passed", exitCode: 0, report: { totals: { passed: 1 } } });
      expect(runs[1]!.report?.tests.map((test) => [test.id.includes("test_add"), test.status])).toEqual([[true, "passed"]]);
      expect(TestProofWriteSchema.safeParse(proof).success).toBe(true);
      expect(TestProofSchema.parse(JSON.parse(serializeTestProof(proof))).originalRuns).toHaveLength(2);
    });

    it("is kept only when the clean round asks, and never with the sandbox's reports", async () => {
      expect((await replay(base(), true)).proof.originalRuns).toBeUndefined();
      expect((await replay(base(), true, { keepOriginalRuns: true, untrustedReports: true })).proof.originalRuns).toBeUndefined();
    });

    it("is the first part a too-large proof drops", async () => {
      const { proof } = await replay(base(), true, { keepOriginalRuns: true });
      const items = Array.from({ length: 200 }, (_, index) => ({ checkId: `readiness:${String(index)}`, label: "l".repeat(1_000), granularity: "check" as const, verdict: "proves_change" as const, reason: "failed_on_old" as const }));
      const read = TestProofSchema.parse(JSON.parse(serializeTestProof({ ...proof, items })));
      expect(read.originalRuns).toBeUndefined();
      expect(read.items).toHaveLength(200);
    });
  });

  afterAll(() => {
    const table = (rows: readonly Scored[], key: "full" | "bare") => {
      const correct = rows.filter((row) => (row.truth === "proves" ? provesAll(row[key]) : !provesAny(row[key]))).length;
      const falseProof = rows.filter((row) => row.truth === "does_not_prove" && provesAny(row[key])).length;
      return `${String(correct)}/${String(rows.length)} correct, ${String(falseProof)} false proof`;
    };
    const tuning = scored.filter((row) => !row.heldOut);
    const held = scored.filter((row) => row.heldOut);
    const lines = [
      `B1 corpus: ${String(scored.length)} cases (${String(tuning.length)} tuning, ${String(held.length)} held out)`,
      `  full text: tuning ${table(tuning, "full")}; held out ${table(held, "full")}`,
      `  no text:   tuning ${table(tuning, "bare")}; held out ${table(held, "bare")}`,
      ...scored.map((row) => `  ${row.heldOut ? "H" : "T"} ${row.id} [${row.language}, ${row.source}] truth=${row.truth} full=${row.full.map((item) => item.reason).join(",")} bare=${row.bare.map((item) => item.reason).join(",")}`),
    ];
    // B1_CORPUS_REPORT=<file>: the scorecard, for the lane's report.
    const out = process.env["B1_CORPUS_REPORT"];
    if (out !== undefined && out !== "") writeFileSync(out, `${lines.join("\n")}\n`);
  });
});
