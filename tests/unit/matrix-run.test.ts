// Matrix v0 (scripts/matrix/run.ts and pair.ts): the command's arguments, the secrets it reads, and one cell scored end to end through the whole command against fakes of Rovara's API, GitHub, git and the clock.
// What these pin: it refuses before any request when the hidden repo is visible to the beta GitHub App, when a token is missing or an unresolved reference, and when the beta pair moves; and it writes a record and a
// scoreboard that hold codes, never a token.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PairMovedError, matrixMain, parseRunArgs, runMatrix, secretFrom, type RunDeps } from "../../scripts/matrix/run.js";
import { awsPairReader, samePair, shaFrom } from "../../scripts/matrix/pair.js";

const CODE = "a".repeat(40);
const CLOUD = "b".repeat(40);
const TOKENS = { MATRIX_OWNER_TOKEN: "owner-credential-one", MATRIX_HIDDEN_TOKEN: "hidden-credential-two", MATRIX_FIXTURE_TOKEN: "fixture-credential-three" };

const configText = (extra: Record<string, unknown> = {}): string => JSON.stringify({
  environment: "beta", betaHosts: ["app.beta.example.test"], prodHosts: ["app.prod.example.test"], apiUrl: "https://app.beta.example.test", webHost: "app.beta.example.test",
  bots: { owner: { tokenEnv: "MATRIX_OWNER_TOKEN" } }, projects: { "node-small": "matrix-node-small" }, pollSeconds: 5,
  hidden: { repo: "hidden-org/matrix-hidden", tokenEnv: "MATRIX_HIDDEN_TOKEN" },
  fixtures: { tokenEnv: "MATRIX_FIXTURE_TOKEN", repos: { "node-small": { repo: "fixture-org/matrix-node-small", baseTag: "base-1" } } },
  pair: { codeShaParameter: "/example/code/beta", cloudStackName: "ExampleWeb" }, ...extra,
});

interface Setup { deps: RunDeps; requests: string[]; logs: string[]; argv: string[]; outDir: string; pairReads: { count: number } }

function setup(options: { needsProject?: string[]; spendUnknown?: boolean; visibleRepos?: unknown; pairs?: Array<{ codeSha: string; cloudSha: string }>; env?: Record<string, string | undefined> } = {}): Setup {
  const dir = mkdtempSync(join(tmpdir(), "matrix-run-test-"));
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, configText(options.needsProject === undefined ? {} : { needsProject: options.needsProject, projects: {} }));
  const requests: string[] = [];
  const logs: string[] = [];
  const clock = { now: Date.parse("2026-12-10T10:00:00.000Z") };
  const pairReads = { count: 0 };
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    requests.push(`${method} ${url.host}${url.pathname}`);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (url.pathname.startsWith("/v1/dev/client/repositories")) return json(options.visibleRepos ?? { repositories: [{ fullName: "fixture-org/matrix-node-small" }] });
    if (method === "POST" && url.pathname === "/v1/dev/tasks") return json({ task: { taskId: "task-1" } });
    if (url.pathname === "/v1/dev/tasks/task-1") return json({ task: { statusView: { state: "ready_to_merge" }, pullRequests: [{ url: "https://github.com/fixture-org/matrix-node-small/pull/3" }], testing: { result: "verified" }, ...(options.spendUnknown === true ? {} : { spent: { usd: 0.3 } }), sessionUrl: "https://app.beta.example.test/s/ses_1" } });
    if (url.pathname === "/v1/dev/tasks") return json({ tasks: [{ taskId: "task-1", statusView: { state: "ready_to_merge" }, pullRequests: [{ url: "x" }] }] });
    if (url.pathname.startsWith("/repos/")) return json({ head: { ref: "rovara/task-1" } });
    return json({});
  }) as typeof fetch;
  const exec: RunDeps["exec"] = async (file, args) => {
    if (file === "git" && args[0] === "clone") {
      const target = args.at(-1)!;
      mkdirSync(join(target, "cells", "D1"), { recursive: true });
      writeFileSync(join(target, "cells", "D1", "oracle.json"), JSON.stringify({ kind: "diff", assertions: [{ kind: "unchanged", path: "package.json" }] }));
    }
    if (file === "git" && args[0] === "ls-remote") return { code: 0, stdout: `${"c".repeat(40)}\trefs/heads/main\n${"c".repeat(40)}\trefs/tags/base-1\n`, stderr: "" };
    if (file === "git" && args[0] === "diff") return { code: 1, stdout: "head/README.md\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const reads = options.pairs ?? [{ codeSha: CODE, cloudSha: CLOUD }];
  const deps: RunDeps = {
    fetch: fakeFetch, env: options.env ?? TOKENS, exec, now: () => clock.now, sleep: async (milliseconds) => { clock.now += milliseconds; }, workRoot: dir, log: (line) => { logs.push(line); },
    pairReader: () => ({ read: async () => reads[Math.min(pairReads.count++, reads.length - 1)]! }),
  };
  return { deps, requests, logs, outDir: join(dir, "out"), pairReads, argv: ["--config", configPath, "--cells", "D1", "--trials", "1", "--out-dir", join(dir, "out"), "--run-id", "11111111-2222-3333-4444-555555555555"] };
}

describe("arguments and secrets", () => {
  it("reads the options and refuses what it does not know", () => {
    expect(parseRunArgs(["--config", "c.json", "--cells", "W1, group:A", "--trials", "3", "--require-pass"])).toEqual({ configPath: "c.json", cells: ["W1", "group:A"], trials: 3, outDir: "matrix-out", requirePass: true });
    expect(() => parseRunArgs([])).toThrow("--config <file> is required");
    expect(() => parseRunArgs(["--config", "c", "--bogus"])).toThrow("unknown or incomplete option --bogus");
    expect(() => parseRunArgs(["--config", "c", "--trials", "0"])).toThrow("--trials");
    expect(() => parseRunArgs(["--config", "c", "--code-sha", "abc", "--cloud-sha", CLOUD])).toThrow("40-character");
    expect(() => parseRunArgs(["--config", "c", "--code-sha", CODE])).toThrow("go together");
  });

  it("reads a token from the environment and refuses one that is missing, empty or an unresolved reference, naming the variable and never a value", () => {
    expect(secretFrom({ A: "v" }, "A")).toBe("v");
    for (const env of [{}, { A: "" }, { A: "{{resolve:secretsmanager:x:SecretString:y}}" }]) {
      const thrown = (() => { try { secretFrom(env, "A"); return ""; } catch (error) { return (error as Error).message; } })();
      expect(thrown).toContain("environment variable A");
      expect(thrown).not.toContain("secretsmanager");
    }
  });

  it("reads a commit id out of a bare value or a small document, and compares pairs", () => {
    expect(shaFrom(CODE)).toBe(CODE);
    expect(shaFrom(`{"sha":"${CODE}","at":"x"}`)).toBe(CODE);
    expect(shaFrom("short")).toBeUndefined();
    expect(shaFrom(undefined)).toBeUndefined();
    expect(samePair({ codeSha: CODE, cloudSha: CLOUD }, { codeSha: CODE, cloudSha: CLOUD })).toBe(true);
    expect(samePair({ codeSha: CODE, cloudSha: CLOUD }, { codeSha: CLOUD, cloudSha: CLOUD })).toBe(false);
  });
});

describe("awsPairReader", () => {
  const source = { codeShaParameter: "/p/code", cloudStackName: "Stack", cloudOutputKey: "DeployedCloudSha", region: "us-east-1" };
  it("reads both halves through the AWS CLI with only AWS_ variables, read-only commands, and refuses an unreadable value", async () => {
    const calls: Array<{ args: readonly string[]; env: Record<string, string> | undefined }> = [];
    const exec = (value: string) => async (_file: string, args: readonly string[], options?: { env?: Record<string, string> }) => { calls.push({ args, env: options?.env }); return { code: 0, stdout: `${value}\n`, stderr: "" }; };
    const pair = await awsPairReader(source, exec(CODE), { AWS_PROFILE: "rovara-beta", MATRIX_OWNER_TOKEN: "t" }).read();
    expect(pair).toEqual({ codeSha: CODE, cloudSha: CODE });
    expect(calls.map((call) => call.args.slice(0, 2).join(" "))).toEqual(["ssm get-parameter", "cloudformation describe-stacks"]);
    expect(calls.every((call) => JSON.stringify(call.env) === JSON.stringify({ AWS_PROFILE: "rovara-beta" }) && call.args.includes("us-east-1"))).toBe(true);
    await expect(awsPairReader(source, async () => ({ code: 1, stdout: "", stderr: "denied" })).read()).rejects.toThrow("could not read the beta pair");
  });
});

describe("runMatrix", () => {
  it("scores one cell end to end, writes the record and the scoreboard, and keeps every token out of them", async () => {
    const world = setup();
    const code = await matrixMain(world.argv, world.deps);
    expect(code).toBe(0);
    const record = JSON.parse(readFileSync(join(world.outDir, `matrix-${CODE.slice(0, 12)}-${CLOUD.slice(0, 12)}.json`), "utf8")) as { pair: unknown; cells: Array<{ cellId: string; passes: number; trials: number }>; gate: { status: string }; trialsPerCell: number };
    expect(record.pair).toEqual({ codeSha: CODE, cloudSha: CLOUD });
    expect(record.cells.find((cell) => cell.cellId === "D1")).toMatchObject({ passes: 1, trials: 1 });
    expect(record.cells).toHaveLength(1);
    expect(record.gate.status).toBe("not_proven");
    expect(existsSync(join(world.outDir, "scoreboard.html"))).toBe(true);
    const everything = ["scoreboard.html", "scores.json", `matrix-${CODE.slice(0, 12)}-${CLOUD.slice(0, 12)}.json`].map((name) => readFileSync(join(world.outDir, name), "utf8")).join("\n") + world.logs.join("\n");
    for (const token of Object.values(TOKENS)) expect(everything).not.toContain(token);
    expect(world.logs.at(-1)).toContain("gate: not_proven");
    expect(world.requests.every((request) => /^(?:GET|POST|PATCH|DELETE) (?:app\.beta\.example\.test|api\.github\.com)\//u.test(request))).toBe(true);
  });

  it("reports a cell whose beta project does not exist as needs project: no task started, no trial scored, and not a failure", async () => {
    const world = setup({ needsProject: ["node-small"] });
    expect(await matrixMain(world.argv, world.deps)).toBe(0);
    const record = JSON.parse(readFileSync(join(world.outDir, `matrix-${CODE.slice(0, 12)}-${CLOUD.slice(0, 12)}.json`), "utf8")) as { needsProject: string[]; cells: Array<{ cellId: string; trials: number; fails: number }>; gate: { status: string; reasons: string[] }; totals: { trials: number } };
    expect(record.needsProject).toEqual(["D1"]);
    expect(record.cells).toEqual([expect.objectContaining({ cellId: "D1", trials: 0, fails: 0 })]);
    expect(record.totals.trials).toBe(0);
    expect(record.gate.reasons).toContain("CELLS_NEED_PROJECT");
    expect(record.gate.status).not.toBe("fail");
    expect(world.requests.some((request) => request.startsWith("POST app.beta.example.test/v1/dev/tasks"))).toBe(false);
    expect(readFileSync(join(world.outDir, "scoreboard.html"), "utf8")).toContain("NEEDS PROJECT");
  });

  it("runs three trials of each cell when neither the config nor the command says otherwise", async () => {
    const world = setup();
    const argv = world.argv.filter((_, index) => index !== world.argv.indexOf("--trials") && index !== world.argv.indexOf("--trials") + 1);
    expect(await matrixMain(argv, world.deps)).toBe(0);
    const record = JSON.parse(readFileSync(join(world.outDir, `matrix-${CODE.slice(0, 12)}-${CLOUD.slice(0, 12)}.json`), "utf8")) as { trialsPerCell: number; cells: Array<{ trials: number }> };
    expect(record.trialsPerCell).toBe(3);
    expect(record.cells[0]!.trials).toBe(3);
  });

  it("starts no task when the hidden repo is visible to the beta GitHub App", async () => {
    const world = setup({ visibleRepos: { repositories: [{ fullName: "hidden-org/matrix-hidden" }] } });
    expect(await matrixMain(world.argv, world.deps)).toBe(2);
    expect(world.logs.at(-1)).toContain("pre-flight refused");
    expect(world.requests.some((request) => request.startsWith("POST app.beta.example.test/v1/dev/tasks"))).toBe(false);
  });

  it("refuses before any request when a token is not set", async () => {
    const world = setup({ env: { ...TOKENS, MATRIX_OWNER_TOKEN: undefined } });
    expect(await matrixMain(world.argv, world.deps)).toBe(2);
    expect(world.requests).toHaveLength(0);
    expect(world.logs.at(-1)).toContain("MATRIX_OWNER_TOKEN");
  });

  it("refuses the run when the hidden repo has no spec for a chosen cell", async () => {
    const world = setup();
    world.argv.splice(world.argv.indexOf("D1"), 1, "W1");
    expect(await matrixMain(world.argv, world.deps)).toBe(2);
    expect(world.logs.at(-1)).toContain("holds no spec for W1");
  });

  it("refuses to finish, and writes no record, when the beta pair moved during the run (the scores are kept)", async () => {
    const world = setup({ pairs: [{ codeSha: CODE, cloudSha: CLOUD }, { codeSha: "c".repeat(40), cloudSha: CLOUD }] });
    expect(await matrixMain(world.argv, world.deps)).toBe(2);
    expect(world.logs.at(-1)).toContain("beta pair changed");
    expect(existsSync(join(world.outDir, "scores.json"))).toBe(true);
    expect(existsSync(join(world.outDir, "scoreboard.html"))).toBe(false);
    await expect(runMatrix(parseRunArgs(world.argv), setup({ pairs: [{ codeSha: CODE, cloudSha: CLOUD }, { codeSha: CLOUD, cloudSha: CLOUD }] }).deps)).rejects.toBeInstanceOf(PairMovedError);
  });

  it("exits 1 with --require-pass when the gate is not a pass", async () => {
    const world = setup();
    expect(await matrixMain([...world.argv, "--require-pass"], world.deps)).toBe(1);
  });

  it("does not read the pair from AWS when the pair is given", async () => {
    const world = setup();
    await matrixMain([...world.argv, "--code-sha", CODE, "--cloud-sha", CLOUD], world.deps);
    expect(world.pairReads.count).toBe(0);
  });
});

describe("the budget", () => {
  const run = async (spendUnknown: boolean): Promise<string> => {
    const world = setup({ spendUnknown });
    writeFileSync(world.argv[1]!, JSON.stringify({ ...(JSON.parse(configText()) as Record<string, unknown>), budgetUsd: 1.5 }));
    await matrixMain([...world.argv, "--trials", "2"], world.deps);
    return world.logs.join("\n");
  };

  it("counts a trial whose spend could not be read at its cell's ceiling, not at zero: D1's ceiling is $1.00, so a $1.50 budget has no room for a second trial", async () => {
    const logs = await run(true);
    expect(logs).toContain("D1 trial 1");
    expect(logs).not.toContain("D1 trial 2");
  });

  it("lets the second trial run when the first's spend was read and was small", async () => {
    expect(await run(false)).toContain("D1 trial 2");
  });
});
