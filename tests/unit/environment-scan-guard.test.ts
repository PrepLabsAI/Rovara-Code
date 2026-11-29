// The scan under its guard (SCAN): a hostile file cannot hold the broker, and a thread that cannot be started never means an unguarded run.
import { describe, expect, it, vi } from "vitest";
import { SCAN_WORDS } from "@preplabsai/rovara-code-api";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { boundedReader, resolveScanThreadEntry, scanGuarded, type ThreadEntry } from "@agentx/environment";

const entry = (name: string): ThreadEntry => ({ url: new URL(name, import.meta.url), execArgv: ["--import", "tsx"] });
const REAL = entry("../../packages/environment/src/scan/thread.ts");
const reader = (files: Record<string, string>) => boundedReader(Object.keys(files), (path) => Promise.resolve(files[path])).reader;
const input = { repo: "svc", commit: "c".repeat(40) };

describe("the scan thread", () => {
  it("answers what the pure scan answers for a repository that finishes in time", async () => {
    const result = await scanGuarded(reader({ "go.mod": "module x\n\ngo 1.22\n", "main_test.go": "package main\n" }), input, { entry: REAL, timeoutMs: 30_000 });
    expect(result.state).toBe("read");
    expect(result.install.map((line) => line.text)).toEqual(["go mod download", "go build ./..."]);
  });

  it("ends a thread that never finishes at the limit and answers partial with no lines", async () => {
    const started = Date.now();
    const result = await scanGuarded(reader({ "go.mod": "module x\n" }), input, { entry: entry("../support/env-detect-stuck-thread.ts"), timeoutMs: 500 });
    expect(result).toMatchObject({ state: "partial", words: SCAN_WORDS.tooSlow, install: [], checks: [] });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("answers unavailable, and never runs unguarded, when the thread entry file does not exist", async () => {
    const missing = await scanGuarded(reader({ "go.mod": "module x\n" }), input, { entry: { url: new URL("../support/does-not-exist.js", import.meta.url), execArgv: [] } });
    expect(missing).toMatchObject({ state: "unavailable", words: SCAN_WORDS.noGuard, install: [] });
  });

  it("finds its entry beside the Lambda handler: none there is unavailable, the built bundle there reads", async () => {
    const root = mkdtempSync(join(tmpdir(), "scan-lambda-"));
    try {
      expect(resolveScanThreadEntry({ LAMBDA_TASK_ROOT: root })).toBeUndefined();
      expect(await scanGuarded(reader({ "go.mod": "module x\n" }), input, { environment: { LAMBDA_TASK_ROOT: root } })).toMatchObject({ state: "unavailable", words: SCAN_WORDS.noGuard });
      await build({ entryPoints: [fileURLToPath(new URL("../../packages/environment/src/scan/thread.ts", import.meta.url))], bundle: true, platform: "node", target: "node22", outfile: join(root, "scan-thread.js"), logLevel: "silent" });
      const found = resolveScanThreadEntry({ LAMBDA_TASK_ROOT: root });
      expect(found).toBeDefined();
      expect(await scanGuarded(reader({ "go.mod": "module x\n" }), input, { environment: { LAMBDA_TASK_ROOT: root }, timeoutMs: 30_000 })).toMatchObject({ state: "read" });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("does not count slow code-host reads as the thread's own time, and still ends at the overall cap", async () => {
    // The clock of the starting thread is a fake one that moves only while a host read is outstanding, so the result does not depend on how fast this machine starts the thread (tsx) or runs it.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const files: Record<string, string> = { "go.mod": "module x\n\ngo 1.22\n" };
      for (let n = 0; n < 6; n += 1) files[`pkg${String(n)}/package.json`] = "{}";
      let outstanding = 0;
      const slow = () => boundedReader(Object.keys(files), async (path) => {
        outstanding += 1;
        await new Promise((done) => setTimeout(done, 300));
        outstanding -= 1;
        return files[path];
      }).reader;
      const drive = async <T>(run: Promise<T>): Promise<T> => {
        let finished = false;
        const settled = run.finally(() => { finished = true; });
        while (!finished) {
          if (outstanding > 0) await vi.advanceTimersByTimeAsync(300);
          else await new Promise<void>((resume) => setImmediate(resume));
        }
        return settled;
      };
      // About 8 reads at 300 ms, and a manifest read per folder again (3 s or more of host time) is more than the 1.8 s of thread time, and well under the 20 s wall.
      const result = await drive(scanGuarded(slow(), input, { entry: REAL, timeoutMs: 1_800, wallMs: 20_000 }));
      expect(result.state).toBe("read");
      const tooSlow = await drive(scanGuarded(slow(), input, { entry: REAL, timeoutMs: 1_800, wallMs: 1_500 }));
      expect(tooSlow).toMatchObject({ state: "partial", words: SCAN_WORDS.tooSlow, install: [] });
    } finally { vi.useRealTimers(); }
  });
});
