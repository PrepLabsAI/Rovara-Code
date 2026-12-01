import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { executorSmokeDockerArgs, explainExecutorSmokeFailure, repoExecutorSeccompProfilePath, SMOKE_KERNEL_WITHOUT_FILTER_COUNT_FLAG } from "../../scripts/executor-smoke.js";
import { smokeTestExecutor, type Runner } from "../../scripts/release-common.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

describe("the executor image smoke command", () => {
  it("runs the executor the way the host does: sandbox profile, no capability, read-only, no network", () => {
    const args = executorSmokeDockerArgs("rovara-e2e-executor:ci");
    const optionValues = (name: string) => args.filter((value, index) => args[index - 1] === name);
    expect(args.slice(0, 2)).toEqual(["run", "--rm"]);
    expect(args).toEqual(expect.arrayContaining(["--init", "--network", "none", "--cap-drop=ALL", "--read-only", "--shm-size", "1g"]));
    expect(optionValues("--security-opt")).toEqual(["no-new-privileges", `seccomp=${repoExecutorSeccompProfilePath()}`]);
    expect(optionValues("--tmpfs")).toEqual(["/tmp:rw,exec,nosuid,nodev,size=512m"]);
    expect(args.slice(-3)).toEqual(["rovara-e2e-executor:ci", "node", "/opt/agentx/packages/verifier/dist/executor/smoke.js"]);
    expect(args.join(" ")).not.toMatch(/--privileged|--cap-add|seccomp=unconfined|--no-sandbox/);
  });

  it("refuses a profile whose digest differs from the pin, and one that is missing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smoke-profile-")); dirs.push(dir);
    const changed = join(dir, "profile.json");
    await writeFile(changed, `${await readFile(repoExecutorSeccompProfilePath(), "utf8")} `);
    expect(() => executorSmokeDockerArgs("image", changed)).toThrow(/executor-seccomp-profile-digest-mismatch/);
    expect(() => executorSmokeDockerArgs("image", join(dir, "absent.json"))).toThrow(/executor-seccomp-profile-unreadable/);
  });
});

describe("the release path's executor smoke test", () => {
  // The release path echoes the smoke run's stderr for the operator; keep the test output pristine.
  beforeEach(() => { vi.spyOn(process.stderr, "write").mockImplementation(() => true); });
  afterEach(() => { vi.restoreAllMocks(); });

  it("does not blame the sandbox for an early exit alone: it says probably the sandbox, or another early crash", () => {
    const text = explainExecutorSmokeFailure("chromium smoke failed: chromium exited before it opened a debugging port: segfault")!;
    expect(text).toMatch(/probably its sandbox, or another early crash/);
    expect(text).not.toMatch(/sandbox could not start in this Docker VM/);
    expect(text).toContain("kernel.apparmor_restrict_unprivileged_userns=0");
  });

  it("recognises the sandbox failures Chromium and the smoke check report", () => {
    for (const text of ["No usable sandbox!", "Failed to move to new namespace: PID namespaces supported", "chromium exited before it opened a debugging port: x", "chromium is not sandboxed: renderer-has-no-extra-seccomp-filter"]) {
      expect(explainExecutorSmokeFailure(text), text).not.toBeNull();
    }
    expect(explainExecutorSmokeFailure("unexpected page text: nope")).toBeNull();
  });
});

describe("smokeTestExecutor on the release host (EXECUTOR-AMD64-2)", () => {
  const ran = (status: number, stdout = "", stderr = "") => ({ status, stdout, stderr });
  function runnerReturning(result: ReturnType<typeof ran>) {
    const calls: string[][] = [];
    const runner = { capture: (command: string, args: readonly string[]) => { calls.push([command, ...args]); return result; } } as unknown as Runner;
    return { runner, calls };
  }
  let stdout: MockInstance<typeof process.stdout.write>;
  beforeEach(() => { vi.spyOn(process.stderr, "write").mockImplementation(() => true); stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true); });
  afterEach(() => { vi.restoreAllMocks(); });
  const printed = () => stdout.mock.calls.map((call) => String(call[0])).join("");

  it("is strict by default: no flag reaches the container, so CI and test-deploy refuse a kernel that cannot show the filter count", async () => {
    const { runner, calls } = runnerReturning(ran(0, "chromium ok (sandboxed)\n"));
    await smokeTestExecutor(runner, "img");
    expect(calls[0]).not.toContain(SMOKE_KERNEL_WITHOUT_FILTER_COUNT_FLAG);
    expect(calls[0]!.slice(-3)).toEqual(["img", "node", "/opt/agentx/packages/verifier/dist/executor/smoke.js"]);
    expect(printed()).toBe("");
  });

  it("with the release's option passes the flag to the smoke script only, and carries the partial notice into the release log", async () => {
    const notice = "SANDBOX-ATTESTATION-PARTIAL: kernel 4.14 does not report Seccomp_filters";
    const { runner, calls } = runnerReturning(ran(0, `${notice}\n`));
    await smokeTestExecutor(runner, "img", { kernelMayLackFilterCount: true });
    expect(calls[0]!.slice(-2)).toEqual(["/opt/agentx/packages/verifier/dist/executor/smoke.js", SMOKE_KERNEL_WITHOUT_FILTER_COUNT_FLAG]);
    expect(calls[0]!.indexOf(SMOKE_KERNEL_WITHOUT_FILTER_COUNT_FLAG)).toBe(calls[0]!.length - 1);
    expect(printed()).toBe(`${notice}\n`);
  });

  it("a full verdict on a kernel that reports the count prints no partial notice, and any failure still fails the release", async () => {
    const full = runnerReturning(ran(0, "chromium ok (sandboxed)\n"));
    await smokeTestExecutor(full.runner, "img", { kernelMayLackFilterCount: true });
    expect(printed()).toBe("");
    const failed = runnerReturning(ran(1, "", "chromium smoke failed: chromium is not sandboxed: renderer-shares-pid-namespace\n"));
    await expect(smokeTestExecutor(failed.runner, "img", { kernelMayLackFilterCount: true })).rejects.toThrow(/executor image smoke test failed|sandbox/);
  });

  it("only the release's executor build passes the option", () => {
    expect(readFileSync("scripts/release-production.ts", "utf8")).toContain("smokeTestExecutor(smokeRunner, built, { kernelMayLackFilterCount: true })");
    expect(readFileSync("scripts/test-deploy.ts", "utf8")).toContain("smokeTest: smokeTestExecutor,");
    expect(readFileSync(".github/workflows/ci.yml", "utf8")).not.toContain("allow-kernel-without-seccomp-filter-count");
    expect(readFileSync(".github/workflows/release.yml", "utf8")).not.toContain("allow-kernel-without-seccomp-filter-count");
  });
});
