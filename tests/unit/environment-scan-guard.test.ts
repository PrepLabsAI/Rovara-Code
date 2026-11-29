// The scan under its guard (SCAN): a hostile file cannot hold the broker, and a thread that cannot be started never means an unguarded run.
import { describe, expect, it } from "vitest";
import { SCAN_WORDS } from "@preplabsai/rovara-code-api";
import { boundedReader, scanGuarded, type ThreadEntry } from "@agentx/environment";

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

  it("answers unavailable, and never runs unguarded, when no thread entry exists", async () => {
    const missing = await scanGuarded(reader({ "go.mod": "module x\n" }), input, { entry: { url: new URL("../support/does-not-exist.js", import.meta.url), execArgv: [] } });
    expect(missing).toMatchObject({ state: "unavailable", words: SCAN_WORDS.noGuard, install: [] });
    const nowhere = await scanGuarded(reader({ "go.mod": "module x\n" }), input, { entry: undefined, timeoutMs: 1_000 });
    // With no entry given the broker looks for its own (a Lambda root, or the package's thread export); either way the answer is one of the two safe states, never an unguarded scan with a hung loop.
    expect(["read", "unavailable"]).toContain(nowhere.state);
  });
});
