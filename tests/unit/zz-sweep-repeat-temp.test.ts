// TEMPORARY (FLAKE-SECRETS-PROC): runs the real /proc daemon scenario many times on the CI runner, to catch the rare failure and print why the sweep gave up. Removed before merge.
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseCommandLine } from "@agentx/contracts";
import { runContainerCommand, type ContainerExec } from "../../packages/worker/src/devcontainer.js";
import { SECRET_LINE_MARKER } from "../../packages/worker/src/secret-line-guard.js";

const table = (): string => { try { return execFileSync("ps", ["-eo", "pid,ppid,uid,stat,wchan:20,comm", "--no-headers"], { encoding: "utf8" }); } catch (caught) { return `ps failed: ${String(caught)}`; } };

describe.skipIf(process.platform !== "linux")("temporary: the real /proc scenario, repeated", () => {
  it("60 rounds", async () => {
    const root = await mkdtemp(join(tmpdir(), "zz-rep-"));
    const exec: ContainerExec = (argv, options) => new Promise((resolve) => {
      const child = spawn(argv[0]!, argv.slice(1), { env: { PATH: process.env["PATH"] ?? "", ...options.env }, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
      child.on("close", (code) => resolve({ exitCode: code, stdout, stderr: "" }));
    });
    const failures: string[] = [];
    const slow: string[] = [];
    console.log(`SWEEP-REPEAT survey: uid=${String(process.getuid?.())} pid=${process.pid}\n${table().split("\n").filter((line) => / [DZT]\S* /.test(line) || line.includes(` ${String(process.getuid?.())} `)).slice(0, 40).join("\n")}`);
    for (let round = 0; round < 60; round += 1) {
      const pidFile = join(root, `daemon-${round}.pid`);
      const line = parseCommandLine(`bash -c 'setsid sleep 60 >/dev/null 2>&1 & echo $! > ${pidFile}'`, ".", 30);
      const started = Date.now();
      try {
        const result = await runContainerCommand(exec, root, { ...line, env: { [SECRET_LINE_MARKER]: `rep-${round}`, NPM_TOKEN: "x" } });
        if (result.exitCode !== 0) failures.push(`round ${round}: exit ${result.exitCode}`);
        await readFile(pidFile, "utf8");
      } catch (caught) {
        const error = caught as Error & { diagnostic?: string };
        failures.push(`round ${round} after ${Date.now() - started} ms: ${error.message}\n${error.diagnostic ?? "(no diagnostic)"}\n--- process table ---\n${table().split("\n").filter((entry) => entry.trim() !== "").slice(0, 120).join("\n")}`);
      }
      if (Date.now() - started > 2_000) slow.push(`round ${round}: ${Date.now() - started} ms`);
    }
    await rm(root, { recursive: true, force: true });
    if (slow.length > 0) console.log(`SWEEP-REPEAT slow rounds:\n${slow.join("\n")}`);
    expect(failures.join("\n=====\n")).toBe("");
  }, 600_000);
});
