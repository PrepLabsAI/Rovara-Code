// A planned Python command that the task image cannot start (R2 of the 14 Dec retest: `python: not found`) is a plan finding the planner revises, not a silent "couldn't run" after approval.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DockerCli } from "@agentx/verifier";
import { planDryRunFindings } from "../../packages/broker/src/developer/plan-dry-run-results.js";
import { planDryRunScope, pythonProgramOf, runPlanDryRun, type ProposedCheckToTry } from "../../packages/worker/src/plan-dry-run.js";

const cleanup: string[] = [];
afterEach(async () => { await Promise.all(cleanup.splice(0).map((folder) => rm(folder, { recursive: true, force: true }))); });

const check = (executable: string, args: string[] = ["-m", "pytest"]): ProposedCheckToTry => ({ command: { cwd: "app", executable, args, timeoutSeconds: 60 } });

/** A Docker that answers `docker run --entrypoint <program> <image> --version` with the exit code the image gives: 127 for a program it does not have. */
function dockerOf(has: ReadonlySet<string>, calls: string[][], overrides: { code?: number } = {}): DockerCli {
  return {
    async run(args) {
      calls.push(args);
      if (args[0] !== "run") return { code: 0, stdout: "", stderr: "" };
      const program = args[args.indexOf("--entrypoint") + 1]!;
      return { code: overrides.code ?? (has.has(program) ? 0 : 127), stdout: "", stderr: "exec: not found" };
    },
  };
}

async function dryRun(checks: ProposedCheckToTry[], options: { docker: DockerCli; probeImage?: string }) {
  const base = await mkdtemp(join(tmpdir(), "plan-probe-"));
  cleanup.push(base);
  return runPlanDryRun({
    planText: "a plan", checks, repositoryPath: "app", repositories: [{ repositoryId: "app", directory: base }], signal: new AbortController().signal, docker: options.docker,
    config: { executorImage: "executor:test", runRoot: join(base, "candidates", "web-api-runs") },
    materialize: async ({ destination }) => { await mkdir(destination, { recursive: true }); return { status: "READY" as const }; },
    builtinOnly: true, ...(options.probeImage === undefined ? {} : { probeImage: options.probeImage }),
  });
}
const classesOf = (report: Awaited<ReturnType<typeof dryRun>>): string[] => (report.status === "COMPLETE" ? report.checks.map((entry) => entry.class) : []);

describe("a Python program the task image does not have is 'broken' on the plan, a program it has says nothing", () => {
  it("looks for `python`, `uv` and `poetry` in the task image with `--version` (no network, read-only), and only those", async () => {
    const calls: string[][] = [];
    const report = await dryRun([check("python"), check("python3"), check("uv", ["run", "pytest"]), check("poetry", ["run", "pytest"]), check("pytest", []), check(".venv/bin/pytest", []), check("python3.12")], { docker: dockerOf(new Set(["python3", "uv"]), calls), probeImage: "task-image:test" });
    // A bare `python` is run as `python3` (project-python.ts), which the image has; `python3` and `uv` are there (so nothing is said); `poetry` and `python3.12` are not; pytest and a path are never looked for (their dependencies are not installed in the base export).
    expect(classesOf(report)).toEqual(["not-checked", "not-checked", "not-checked", "broken", "not-checked", "not-checked", "broken"]);
    const probes = calls.filter((args) => args[0] === "run");
    expect(probes).toHaveLength(5);
    expect(probes.map((args) => args[args.indexOf("--entrypoint") + 1])).toEqual(["python3", "python3", "uv", "poetry", "python3.12"]);
    for (const args of probes) {
      expect(args).toContain("task-image:test");
      expect(args).toContain("--network");
      expect(args[args.indexOf("--network") + 1]).toBe("none");
      expect(args).toContain("--read-only");
      expect(args.slice(args.indexOf("task-image:test") + 1)).toEqual(["--version"]);
    }
  });

  it("is a plan-quality finding, `check-broken-on-base`, for exactly the checks whose program is missing", async () => {
    const report = await dryRun([check("poetry", ["run", "pytest"]), check("python3")], { docker: dockerOf(new Set(["python3"]), []), probeImage: "task-image:test" });
    const results = (report.status === "COMPLETE" ? report.checks : []).map((entry, index) => ({ checkId: `proposed-${String(index + 1)}`, class: entry.class }));
    const findings = planDryRunFindings({ outcome: { status: "TRIED", results } });
    expect(findings.map((finding) => finding.code)).toEqual(["check-broken-on-base"]);
    expect(findings[0]).toMatchObject({ checkIds: ["proposed-1"] });
  });

  it("without a task image nothing is looked for (as before); an image this host does not have, or any other answer, says nothing and never stops the other checks", async () => {
    const calls: string[][] = [];
    const without = await dryRun([check("python")], { docker: dockerOf(new Set(), calls) });
    expect(classesOf(without)).toEqual(["not-checked"]);
    expect(calls).toEqual([]);
    const missingImage = await dryRun([check("python"), check("python3")], { docker: dockerOf(new Set(), [], { code: 125 }), probeImage: "task-image:test" });
    expect(classesOf(missingImage)).toEqual(["not-checked", "not-checked"]);
  });

  it("while the install is pending the dry run is still asked for a Python program (it does not depend on the install), and only then", () => {
    expect(planDryRunScope([check("python")], true)).toBeUndefined();
    expect(planDryRunScope([check("python")], true, { probes: true })).toEqual({ builtinOnly: true });
    expect(planDryRunScope([check("pytest", [])], true, { probes: true })).toBeUndefined();
    expect(pythonProgramOf({ executable: "python3.12" })).toBe("python3.12");
    expect(pythonProgramOf({ executable: "python" })).toBe("python3");
    expect(pythonProgramOf({ executable: "/usr/bin/python" })).toBeUndefined();
  });
});
