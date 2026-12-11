import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";

// Package-free (node built-ins only): this file runs in the stand-in container.

/**
 * Lane R3-11. Starts the OFFICIAL Firebase Auth emulator (`firebase emulators:start --only auth`, from the `firebase-tools` the executor image carries under `/opt/firebase-tools`) as a child of the
 * stand-in, on loopback only. The container's root is read-only, so everything the tool writes (its home, its config store, its temp files, its debug log) goes under a work directory inside the
 * run's own output mount. The Auth emulator needs no Java (the Firestore emulator does; it is not part of this image).
 */
export const FIREBASE_TOOLS_CLI = "/opt/firebase-tools/node_modules/firebase-tools/lib/bin/firebase.js";
export const EMULATOR_HUB_PORT = 4400;
export const EMULATOR_LOGGING_PORT = 4500;
const POLL_MS = 100;
const STOP_GRACE_MS = 3000;

export type EmulatorStartInput = Readonly<{
  cli: string;
  projectId: string;
  port: number;
  workDir: string;
  timeoutMs: number;
  /** Test seams. */
  spawnImpl?: typeof spawn;
  nodeExecutable?: string;
  sleep?: (ms: number) => Promise<void>;
}>;
export type EmulatorProcess = Readonly<{ stop(): Promise<void>; exited(): boolean }>;

/** The emulator's own config: Auth on loopback, no UI, and the hub and logging ports fixed (the defaults can be taken). Nothing here is read from the customer's `firebase.json`. */
export const emulatorConfigText = (port: number): string =>
  JSON.stringify({ emulators: { auth: { host: "127.0.0.1", port }, ui: { enabled: false }, hub: { host: "127.0.0.1", port: EMULATOR_HUB_PORT }, logging: { host: "127.0.0.1", port: EMULATOR_LOGGING_PORT }, singleProjectMode: true } });

/** The only environment the tool sees: a work directory for everything it writes, no network helpers and nothing of the stand-in's config. */
export function emulatorEnvironment(workDir: string, parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { PATH: parent.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: join(workDir, "home"), XDG_CONFIG_HOME: join(workDir, "home", "config"), XDG_CACHE_HOME: join(workDir, "home", "cache"), TMPDIR: join(workDir, "tmp"), CI: "1", NO_UPDATE_NOTIFIER: "1", FIREBASE_CLI_DISABLE_UPDATE_CHECK: "true", NODE_ENV: "production" };
}

/** True when the emulator's root answers that it is ready (`{"authEmulator":{"ready":true}}`). */
function emulatorReady(port: number): Promise<boolean> {
  return new Promise((done) => {
    const probe = httpRequest({ host: "127.0.0.1", port, path: "/", method: "GET", timeout: 1000 }, (answer) => {
      const chunks: Buffer[] = [];
      answer.on("data", (chunk: Buffer) => chunks.push(chunk));
      answer.on("end", () => { try { done((JSON.parse(Buffer.concat(chunks).toString("utf8")) as { authEmulator?: { ready?: boolean } }).authEmulator?.ready === true); } catch { done(false); } });
      answer.on("error", () => done(false));
    });
    probe.on("timeout", () => { probe.destroy(); done(false); });
    probe.on("error", () => done(false));
    probe.end();
  });
}

function waitForExit(child: ChildProcess, ms: number): Promise<boolean> {
  return new Promise((done) => {
    if (child.exitCode !== null || child.signalCode !== null) { done(true); return; }
    const timer = setTimeout(() => done(false), ms);
    child.once("exit", () => { clearTimeout(timer); done(true); });
  });
}

/** Starts the emulator and returns once its Auth service answers; throws when it exits first or the time runs out (the stand-in then never becomes ready and the host reads "stand-in failed"). */
export async function startAuthEmulator(input: EmulatorStartInput): Promise<EmulatorProcess> {
  for (const directory of ["home", "tmp", "project"]) mkdirSync(join(input.workDir, directory), { recursive: true });
  const projectDir = join(input.workDir, "project");
  writeFileSync(join(projectDir, "firebase.json"), emulatorConfigText(input.port));
  const run = input.spawnImpl ?? spawn;
  const child = run(input.nodeExecutable ?? process.execPath, [input.cli, "emulators:start", "--only", "auth", "--project", input.projectId, "--config", "firebase.json"], { cwd: projectDir, env: emulatorEnvironment(input.workDir, process.env), stdio: "ignore" });
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const stop = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    if (!(await waitForExit(child, STOP_GRACE_MS))) { child.kill("SIGKILL"); await waitForExit(child, STOP_GRACE_MS); }
  };
  const deadline = Date.now() + input.timeoutMs;
  for (;;) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error("the Firebase emulator exited before it was ready");
    if (await emulatorReady(input.port)) return { stop, exited: () => child.exitCode !== null || child.signalCode !== null };
    if (Date.now() >= deadline) { await stop(); throw new Error("the Firebase emulator was not ready in time"); }
    await sleep(POLL_MS);
  }
}
