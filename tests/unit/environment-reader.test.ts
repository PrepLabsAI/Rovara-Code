// The bounded reader every detector and the scan read through (packages/environment): listed safe paths only, a cache, a per-file cap and one byte budget shared by every reader of it.
import { describe, expect, it } from "vitest";
import { ENV_DETECT_MAX_FILE_BYTES, ENV_DETECT_MAX_PATHS, ENV_DETECT_MAX_TOTAL_BYTES, boundedReader } from "@agentx/environment";
import { runDetectors } from "../../packages/worker/src/env-detect/index.js";

type Files = Record<string, string>;

describe("the bounded reader", () => {
  it("reads only listed, safe paths, caches, and refuses a file over the limit or past the total", async () => {
    let loads = 0;
    const big = "x".repeat(ENV_DETECT_MAX_FILE_BYTES + 1);
    const { reader } = boundedReader(["a.txt", "../escape", "/abs", "big.txt", "w\\in"], (path) => { loads += 1; return Promise.resolve(path === "big.txt" ? big : "hello"); });
    expect(reader.paths).toEqual(["a.txt", "big.txt"]);
    expect(await reader.read("a.txt")).toBe("hello");
    expect(await reader.read("a.txt")).toBe("hello");
    expect(loads).toBe(1);
    expect(await reader.read("../escape")).toBeUndefined();
    expect(await reader.read("not-listed")).toBeUndefined();
    expect(await reader.read("big.txt")).toBeUndefined();
  });
  it("cuts a huge path list, says so, and survives a loader that throws", async () => {
    const paths = Array.from({ length: ENV_DETECT_MAX_PATHS + 10 }, (_, index) => `f${String(index)}.py`);
    const bounded = boundedReader(paths, () => Promise.reject(new Error("disk")));
    expect(bounded.reader.paths).toHaveLength(ENV_DETECT_MAX_PATHS);
    expect(bounded.truncated).toBe(true);
    expect(await bounded.reader.read("f0.py")).toBeUndefined();
    await expect(runDetectors(bounded.reader, "service")).resolves.toBeDefined();
  });
  it("shares one byte budget across every detector", async () => {
    const files: Files = {};
    for (let index = 0; index < 40; index += 1) files[`src/m${String(index)}.py`] = "#".repeat(200_000);
    const bounded = boundedReader(Object.keys(files), (path) => Promise.resolve(files[path]));
    await runDetectors(bounded.reader, "service");
    expect(bounded.bytesRead()).toBeLessThanOrEqual(ENV_DETECT_MAX_TOTAL_BYTES);
  });
});
