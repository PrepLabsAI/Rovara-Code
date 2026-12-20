// TE-H1: stopping the project's app waits for the WHOLE process group, not only the shell that started it. A shell dies on SIGTERM at once while the app it started can hold the port a moment longer; the next
// side (the candidate's app on the same port) must find the port free, or it is refused as "the app did not start" (found on the first Linux CI run, where the shell is dash).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { startProjectApp } from "../../packages/verifier/src/executor/browser-evidence-chromium.js";

const listening = (port: number) => new Promise<boolean>((resolve) => {
  const socket = connect({ host: "127.0.0.1", port });
  socket.once("connect", () => { socket.destroy(); resolve(true); });
  socket.once("error", () => resolve(false));
});
const freePort = () => new Promise<number>((resolve) => {
  const server = connect({ host: "127.0.0.1", port: 1 });
  server.once("error", () => { resolve(20_000 + Math.floor(Math.random() * 20_000)); });
});

describe("stopping the project's app", () => {
  // The app is a grandchild that takes 400 ms to leave after SIGTERM, while its shell leaves at once.
  const app = (port: number) => `(${JSON.stringify(process.execPath)} -e 'const s=require("http").createServer((q,r)=>r.end("ok")).listen(${String(port)},"127.0.0.1");process.on("SIGTERM",()=>setTimeout(()=>{s.close();process.exit(0)},400))') & wait`;

  it("returns only when nothing of the app is left: the port is free the moment stop() answers", async () => {
    const port = await freePort();
    const started = await startProjectApp({ command: app(port), cwd: process.cwd(), port, readyPath: "/", timeoutMs: 20_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
    if (started.status !== "ready") throw new Error(`the app did not start: ${started.status}`);
    expect(await listening(port)).toBe(true);
    await started.app.stop();
    expect(await listening(port)).toBe(false);
    // A second app on the same port starts at once (the candidate's side after the base code's).
    const again = await startProjectApp({ command: app(port), cwd: process.cwd(), port, readyPath: "/", timeoutMs: 20_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
    expect(again.status).toBe("ready");
    if (again.status === "ready") await again.app.stop();
  }, 60_000);

  // The group is gone while the listener is not: the leader dies on SIGTERM and the app it started belongs to another session (it left the group), which closes its socket 600 ms after the leader is gone. The OS no longer
  // lists the group, so only the port can say the app is still there. (Seen at random on macOS with an ordinary app: the group was listed as empty a few milliseconds before the socket was closed.)
  describe("an app the group view does not hold", () => {
    const scratch = mkdtempSync(join(tmpdir(), "rovara-app-stop-"));
    afterAll(() => { rmSync(scratch, { recursive: true, force: true }); });
    const handedOver = (port: number) => {
      const kid = join(scratch, `kid-${String(port)}.cjs`);
      const leader = join(scratch, `leader-${String(port)}.cjs`);
      writeFileSync(kid, `const server = require("http").createServer((q, r) => r.end("ok")).listen(${String(port)}, "127.0.0.1");
setInterval(() => { try { process.kill(Number(process.env.LEADER), 0); } catch { setTimeout(() => { server.close(); process.exit(0); }, 600); } }, 50);`);
      writeFileSync(leader, `require("child_process").spawn(process.execPath, [${JSON.stringify(kid)}], { detached: true, stdio: "ignore", env: { ...process.env, LEADER: String(process.pid) } }).unref();
setInterval(() => {}, 1000);`);
      return `${JSON.stringify(process.execPath)} ${JSON.stringify(leader)}`;
    };

    it("stop() waits for the port to be free, not only for the group to be gone", async () => {
      const port = await freePort();
      const started = await startProjectApp({ command: handedOver(port), cwd: process.cwd(), port, readyPath: "/", timeoutMs: 20_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
      if (started.status !== "ready") throw new Error(`the app did not start: ${started.status}`);
      expect(await listening(port)).toBe(true);
      await started.app.stop();
      expect(await listening(port)).toBe(false);
      const again = await startProjectApp({ command: handedOver(port), cwd: process.cwd(), port, readyPath: "/", timeoutMs: 20_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
      expect(again.status).toBe("ready");
      if (again.status === "ready") await again.app.stop();
    }, 60_000);
  });

  it("an app that leaves at once: every stop() of a series leaves the port free for the next start", async () => {
    const fast = (port: number) => `${JSON.stringify(process.execPath)} -e 'require("http").createServer((q,r)=>r.end("ok")).listen(${String(port)},"127.0.0.1")'`;
    const port = await freePort();
    for (let round = 0; round < 8; round += 1) {
      const started = await startProjectApp({ command: fast(port), cwd: process.cwd(), port, readyPath: "/", timeoutMs: 20_000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
      expect(started.status, `round ${String(round)}`).toBe("ready");
      if (started.status !== "ready") return;
      await started.app.stop();
      expect(await listening(port), `round ${String(round)}`).toBe(false);
    }
  }, 120_000);
});
