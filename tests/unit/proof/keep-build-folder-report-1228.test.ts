// OP-ROWS 1228, item 2: a keep row in Java or Kotlin lost its proof. The keep reading read equal report digests as "C has no report of its own" (the runner wrote nothing, so C's report is head's very bytes). A Gradle or Maven
// report is read from the build folder, and its digest covers only what the folder said (class, test name, status), so a check that passes the same tests in C and in H has the SAME digest. That equality is the honest keep case.
// What proves such a report is its own is the before/after snapshot (`stale_files`: a folder that holds a file the run did not write is no report at all), not the digest. Only a report read that way skips the digest test.
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandRunReport } from "../../../packages/contracts/src/index.js";
import { controlRunOf, type ControlRunInput, type ReadReport } from "../../../packages/worker/src/verification/old-code-control.js";
import { runWithReport, type RunOutput } from "../../../packages/worker/src/verification/runner-reports.js";

let base: string;
beforeEach(async () => { base = await realpath(await mkdtemp(join(tmpdir(), "agentx-keep-build-"))); });
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

const suite = (...names: string[]): string => `<testsuite name="demo.CalcTest" tests="${String(names.length)}" failures="0">${names.map((name) => `<testcase name="${name}" classname="demo.CalcTest"/>`).join("")}</testsuite>`;
const put = async (root: string, path: string, text: string): Promise<void> => { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), text); };

/** One side of the check: a Gradle run in its own checkout that writes `xml` (or nothing), after `committed` files were there. */
async function side(name: string, xml: string | undefined, committed: Array<[string, string]> = [], tool: "gradle" | "maven" = "gradle"): Promise<CommandRunReport | undefined> {
  const root = join(base, name);
  await mkdir(join(root, "reports"), { recursive: true });
  const folder = tool === "gradle" ? "build/test-results/test" : "target/surefire-reports";
  for (const [file, text] of committed) await put(root, `${folder}/${file}`, text);
  const run = async (): Promise<RunOutput> => { if (xml !== undefined) await put(root, `${folder}/TEST-demo.CalcTest.xml`, xml); return { exitCode: 0, timedOut: false, stdout: "", stderr: "" }; };
  const command = tool === "gradle" ? { cwd: ".", executable: "./gradlew", args: ["test"], timeoutSeconds: 100 } : { cwd: ".", executable: "mvn", args: ["test"], timeoutSeconds: 100 };
  return (await runWithReport({ command, folders: { rootPath: root, reportsRoot: join(root, "reports", "r") }, run })).report;
}
const read = (report: CommandRunReport | undefined): ReadReport & { source: string } => {
  expect(report?.state).toBe("read");
  return report as unknown as ReadReport & { source: string };
};
const input = (control: ControlRunInput["control"], head: ReadReport): ControlRunInput => ({
  checkId: "readiness:0", planned: false, after: "passed", exitCode: 0, trusted: true, touchedTests: ["src/test/java/demo/NewTest.java"], testFilesOnlyAdded: true, headTestFiles: [], idOut: (id) => id, control, head,
});

describe("keep rows from a build folder", () => {
  it("the same results on both sides keep their tests: the build folder's digest is equal and that is no copy", async () => {
    for (const tool of ["gradle", "maven"] as const) {
      const control = read(await side(`c-${tool}`, suite("adds", "subtracts"), [], tool));
      const head = read(await side(`h-${tool}`, suite("adds", "subtracts"), [], tool));
      expect(control.source).toBe("default_folder");
      expect(control.digest).toBe(head.digest);
      const run = controlRunOf(input(control, head));
      expect(run).toMatchObject({ tests: "read", keptPassedCount: 2, controlPassedCount: 2, headPassedCount: 2 });
      expect(run.keptPassed).toHaveLength(2);
    }
  });

  it("a folder holding a file the run did not write is no report, so nothing is kept (a committed or copied report)", async () => {
    const head = read(await side("h", suite("adds", "subtracts")));
    const stale = await side("c", suite("adds", "subtracts"), [["TEST-demo.OldTest.xml", suite("old")]]);
    expect(stale).toEqual({ state: "none", reason: "stale_files" });
    const run = controlRunOf(input("none", head));
    expect(run).toMatchObject({ tests: "no_control_report", keptPassed: [], keptPassedCount: 0 });
  });

  it("a run that wrote no report of its own (the build did not rerun the tests) keeps nothing", async () => {
    const head = read(await side("h", suite("adds")));
    const none = await side("c", undefined, [["TEST-demo.CalcTest.xml", suite("adds")]]);
    expect(none?.state).toBe("none");
    expect(controlRunOf(input("none", head)).tests).toBe("no_control_report");
  });

  it("a report that was not read from a build folder keeps the digest test: equal bytes are no report of its own", () => {
    const tests: ReadReport["tests"] = [{ id: "demo.CalcTest::adds", status: "passed" }];
    const make = (source?: string): ReadReport & { source?: string } => ({ digest: "d".repeat(64), truncated: false, totals: { passed: 1, failed: 0, skipped: 0, error: 0 }, tests, ...(source === undefined ? {} : { source }) });
    for (const [controlSource, headSource] of [["rovara_flag", "rovara_flag"], ["customer_flag", "customer_flag"], [undefined, undefined], ["default_folder", undefined], [undefined, "default_folder"], ["default_folder", "rovara_flag"]] as const) {
      expect(controlRunOf(input(make(controlSource), make(headSource))).tests, `${String(controlSource)}/${String(headSource)}`).toBe("no_control_report");
    }
    expect(controlRunOf(input(make("default_folder"), make("default_folder"))).tests).toBe("read");
  });

  it("different results still read, as before; a build folder's different digest is read without the exemption", async () => {
    const control = read(await side("c", suite("adds", "subtracts")));
    const head = read(await side("h", suite("adds", "subtracts", "multiplies")));
    expect(control.digest).not.toBe(head.digest);
    expect(controlRunOf(input(control, head))).toMatchObject({ tests: "read", keptPassedCount: 2, headPassedCount: 3 });
  });
});
