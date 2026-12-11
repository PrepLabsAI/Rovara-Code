// The bounded reader every detector and the scan read through (packages/environment): listed safe paths only, a cache, a per-file cap and one byte budget shared by every reader of it.
import { describe, expect, it } from "vitest";
import { ENV_DETECT_MAX_FILE_BYTES, ENV_DETECT_MAX_PATHS, ENV_DETECT_MAX_TOTAL_BYTES, ENV_DETECT_READ_CONCURRENCY, boundedReader, profileProject, readInOrder, readRepoRules, scanRepository, type RepositoryReader } from "@agentx/environment";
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

describe("the profile's reads overlap, bounded, and give the same answers as one by one", () => {
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 1));
  const later = (files: Files, delays: (path: string) => number, stats: { now: number; peak: number; total: number }) => (path: string): Promise<string | undefined> => {
    stats.now += 1; stats.total += 1; stats.peak = Math.max(stats.peak, stats.now);
    return new Promise((resolve) => setTimeout(() => { stats.now -= 1; resolve(files[path]); }, delays(path)));
  };
  const RULES: Files = {};
  for (let index = 0; index < 20; index += 1) RULES[`.cursor/rules/r${String(index).padStart(2, "0")}.md`] = `## Test\n\`npm test\`\n\`npm run job${String(index)}\`\n`;
  const FILES: Files = {
    "AGENTS.md": "## Build\n```\nnpm run build\n```\n", "CLAUDE.md": "## Run\n`npm start`\n", "package.json": JSON.stringify({ scripts: { dev: "vite", test: "vitest" }, devDependencies: { vite: "5" } }), "pnpm-lock.yaml": "lock",
    ".env.example": "API_KEY=\nPORT=3000\n", ".env.sample": "DB_URL=\n", "docker-compose.yml": "services:\n  db:\n    image: postgres:16\n", "compose.override.yml": "services:\n  cache:\n    image: redis:7\n", ...RULES,
  };

  it("never runs more than the bound at once, and does overlap", async () => {
    const stats = { now: 0, peak: 0, total: 0 };
    const { reader } = boundedReader(Object.keys(FILES), later(FILES, () => 5, stats));
    await readInOrder(reader, Object.keys(FILES));
    expect(stats.total).toBe(Object.keys(FILES).length);
    expect(stats.peak).toBeGreaterThan(1);
    expect(stats.peak).toBeLessThanOrEqual(ENV_DETECT_READ_CONCURRENCY);
  });

  it("reads each file once, even when it is asked for while it is in flight", async () => {
    const stats = { now: 0, peak: 0, total: 0 };
    const { reader } = boundedReader(["a.md", "b.md"], later({ "a.md": "A", "b.md": "B" }, () => 5, stats));
    reader.prefetch!(["a.md", "b.md", "a.md"]);
    expect(await Promise.all([reader.read("a.md"), reader.read("a.md"), reader.read("b.md")])).toEqual(["A", "A", "B"]);
    expect(stats.total).toBe(2);
  });

  it("gives the rules, the scan and the profile a one-by-one read gives, whatever order the host answers in", async () => {
    const sequential: RepositoryReader = { ...boundedReader(Object.keys(FILES), (path) => tick().then(() => FILES[path])).reader };
    delete (sequential as { prefetch?: unknown }).prefetch;
    const stats = { now: 0, peak: 0, total: 0 };
    const overlapped = boundedReader(Object.keys(FILES), later(FILES, (path) => (path.length * 7) % 11, stats)).reader;
    const run = async (reader: RepositoryReader) => {
      const scan = await scanRepository(reader, { repo: "svc", commit: "c".repeat(40) });
      const profile = await profileProject({ projectId: "p1", reader, scan, context: { secretsStored: new Set<string>() }, now: "2026-12-10T10:00:00Z" });
      return { rules: await readRepoRules(reader), profile };
    };
    expect(await run(overlapped)).toEqual(await run(sequential));
    expect(stats.peak).toBeLessThanOrEqual(ENV_DETECT_READ_CONCURRENCY);
  });

  it("spends the byte budget in the order the files are read, not the order the host answers", async () => {
    const big = "#".repeat(ENV_DETECT_MAX_FILE_BYTES);
    const files: Files = {};
    const names: string[] = [];
    for (let index = 0; index < 20; index += 1) { names.push(`f${String(index).padStart(2, "0")}.md`); files[names[index]!] = big; }
    const answer = async (delay: (path: string) => number, prefetch: boolean) => {
      const bounded = boundedReader(names, (path) => new Promise((resolve) => setTimeout(() => resolve(files[path]), delay(path))));
      const { reader } = bounded;
      const texts = prefetch ? await readInOrder(reader, names) : await (async () => { const out: Array<string | undefined> = []; for (const name of names) out.push(await reader.read(name)); return out; })();
      return { given: texts.map((text) => text !== undefined), bytes: bounded.bytesRead(), exhausted: reader.budgetExhausted!() };
    };
    const oneByOne = await answer(() => 1, false);
    expect(oneByOne.given.filter(Boolean).length).toBeLessThan(names.length);
    expect(await answer((path) => 20 - Number(path.slice(1, 3)), true)).toEqual(oneByOne);
  });
});

