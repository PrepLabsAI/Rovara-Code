// Shared by the worker's signed-in runner tests: the sandbox's runner as a local process runner, and a free port.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { startStandInServer, type RunningStandIn } from "../../packages/verifier/src/hosted-auth/standin-server.js";
import type { BrowserEvidenceWorkInput } from "../../packages/worker/src/browser-evidence-run.js";

export const freePort = () => new Promise<number>((resolvePort, reject) => {
  const server = createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => { const { port } = server.address() as { port: number }; server.close(() => resolvePort(port)); });
});

/** The sandbox's runner, as a local process runner: the same command shape (`cwd` below the workspace root, `env`, a timeout), and an abort stops the command's whole process group. */
export function localRunners(root: string, spawned: string[]): BrowserEvidenceWorkInput["runners"] {
  return {
    kind: "sandbox",
    runProjectCommand: (command, signal) => new Promise((resolveRun, reject) => {
      const executable = command.executable === "node" ? process.execPath : command.executable;
      spawned.push(`${command.executable} ${command.args[0] ?? ""}`.trim());
      const child = spawn(executable, command.args, { cwd: resolve(root, command.cwd), env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", ...command.env }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
      const stop = () => { try { process.kill(-child.pid!, "SIGTERM"); } catch { /* gone */ } };
      const timer = setTimeout(() => { timedOut = true; stop(); }, command.timeoutSeconds * 1000);
      const onAbort = () => stop();
      signal.addEventListener("abort", onAbort, { once: true });
      child.once("error", reject);
      child.once("close", (code) => { clearTimeout(timer); signal.removeEventListener("abort", onAbort); if (signal.aborted) reject(new Error("aborted")); else resolveRun({ exitCode: code, timedOut, stdout, stderr }); });
    }),
  };
}

/**
 * Starts a stand-in on the port its plan names (the app's env carries that port, so a test cannot pick another). Two test files that run at once on one machine would hold the same fixed port for a moment, so a port in use is waited for
 * (a sandbox has a loopback of its own, so this never happens on the worker).
 */
export async function startStandInWhenFree(...[config, options]: Parameters<typeof startStandInServer>): Promise<RunningStandIn> {
  for (let attempt = 0; ; attempt += 1) {
    try { return await startStandInServer(config, options); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || attempt >= 150) throw error;
      await new Promise((done) => setTimeout(done, 200));
    }
  }
}
