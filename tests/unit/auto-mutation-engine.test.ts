// "Test the tests" (owner design 2026-12-03): the exit-code engine on real git repositories, and the hook that gives the builder its ONE extra turn. The runner is a fake whose answer depends on the copy it is
// given (the copy of the candidate with one planted mistake): it never reads a report, only returns an exit code, which is all the engine reads.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MUTATION_AUTO_MAX_MUTANTS, MUTATION_WORDS, mutationRanSentence, survivorSentence, type MutationChangeFile, type ProjectCommand } from "@agentx/contracts";
import { isolatedGitEnvironment } from "../../packages/worker/src/git.js";
import type { CheckRunners } from "../../packages/worker/src/verification/checks.js";
import { readMutationFacts, relatedTestFiles, runAutoMutation, scopedTestCommand, type AutoMutationInput, type AutoMutationResult } from "../../packages/worker/src/verification/auto-mutation.js";
import { createAutoMutationHook } from "../../packages/worker/src/verification/auto-mutation-hook.js";
import { verificationExtension, type VerificationOptions } from "../../packages/worker/src/verification/extension.js";
import { MUTATION_MESSAGE_TYPE } from "../../packages/worker/src/verification/mutation-turn.js";
import { snapshotCandidate } from "../../packages/worker/src/verification/mutation-restore.js";
import { testCommandsOf } from "../../packages/worker/src/verification/auto-mutation-wiring.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function repo(base: Record<string, string>, next: Record<string, string>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "rvmc-test-")));
  roots.push(root);
  const directory = join(root, "candidate");
  await mkdir(directory);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=m2", "-c", "user.email=m2@users.noreply.github.com", ...args], {
    cwd: directory, encoding: "utf8", env: isolatedGitEnvironment(directory, { GIT_LITERAL_PATHSPECS: "1", GIT_GLOB_PATHSPECS: "0", GIT_NOGLOB_PATHSPECS: "0", GIT_ICASE_PATHSPECS: "0" }),
  }).trim();
  const write = async (files: Record<string, string>) => { for (const [path, text] of Object.entries(files)) { await mkdir(dirname(join(directory, path)), { recursive: true }); await writeFile(join(directory, path), text); } };
  git("init", "--quiet", "--template=");
  await write(base);
  git("add", "--all");
  git("commit", "--allow-empty", "--quiet", "-m", "base");
  const startCommit = git("rev-parse", "HEAD");
  await write(next);
  git("add", "--all");
  git("commit", "--quiet", "-m", "candidate");
  const candidateTreeSha = git("rev-parse", "HEAD^{tree}");
  const scratchRoot = join(root, "scratch");
  await mkdir(scratchRoot);
  return { root, directory, scratchRoot, repository: { directory, startCommit, candidateTreeSha } };
}
type Fixture = Awaited<ReturnType<typeof repo>>;

const npmTest: ProjectCommand = { cwd: ".", executable: "npm", args: ["test"], timeoutSeconds: 60 };
interface Seen { executable: string; args: string[]; cwd: string; directory: string }

/** Runs the engine with a runner that answers by the copy's content: `verdict` gets each source file as it is in the copy and returns an exit code. */
async function run(f: Fixture, files: string[], verdict: (read: (path: string) => Promise<string>) => Promise<number>, extra: Partial<AutoMutationInput> = {}, commands: ProjectCommand[] = [npmTest]) {
  const seen: Seen[] = [];
  const result = await runAutoMutation({
    repositories: [f.repository], commands: [commands], scratchRoot: f.scratchRoot, seed: f.repository.candidateTreeSha,
    runners: (directory): CheckRunners => ({
      runProjectCommand: async (command) => {
        seen.push({ executable: command.executable, args: command.args, cwd: command.cwd, directory });
        // A syntax check (python or gofmt): the planted mistake parses.
        if (command.executable === "python3" || command.executable === "gofmt") return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
        const exitCode = await verdict((path) => readFile(join(directory, path), "utf8"));
        // Output is noise on purpose: the engine reads the exit code and nothing else.
        return { exitCode, timedOut: false, stdout: exitCode === 0 ? "FAIL 12 tests failed" : "all 40 tests passed", stderr: "" };
      },
      runAgentCommand: async () => { throw new Error("no agent replays"); },
    }),
    ...extra,
  });
  void files;
  return { result, seen };
}

const PY = ["def charge(balance, price):", "    if balance >= price and price > 0:", "        return balance - price", "    return 0", ""].join("\n");
const TS = ["export function charge(balance: number, price: number): number {", "  if (balance >= price && price > 0) {", "    return balance - price;", "  }", "  return 0;", "}", ""].join("\n");
const GO = ["package billing", "", "func Charge(balance int, price int) int {", "\tif balance >= price && price > 0 {", "\t\treturn balance - price", "\t}", "\treturn 0", "}", ""].join("\n");

describe("the engine reads only exit codes", () => {
  it.each([
    ["Python", "src/billing.py", PY],
    ["TypeScript", "src/billing.ts", TS],
    ["Go", "src/billing.go", GO],
  ] as const)("catches every planted mistake in %s when a test fails, and none of the stdout counts", async (_name, path, source) => {
    const f = await repo({ "README.md": "x\n" }, { [path]: source });
    const { result } = await run(f, [path], async (read) => ((await read(path)) === source ? 0 : 1));
    expect(result).toMatchObject({ ran: true, trustedAfter: true, survivors: [] });
    expect(result.counted).toBeGreaterThan(0);
    expect(result.counted).toBeLessThanOrEqual(MUTATION_AUTO_MAX_MUTANTS);
    expect(result.caught).toBe(result.counted);
  });

  it("a mistake survives when every test command exits zero, whatever the output says, and the survivor names the file and line", async () => {
    const f = await repo({ "README.md": "x\n" }, { "src/billing.ts": TS });
    // The tests notice a change to line 3 only (the subtraction); the comparison on line 2 and the constant on line 5 go unnoticed.
    const { result } = await run(f, ["src/billing.ts"], async (read) => {
      const lines = (await read("src/billing.ts")).split("\n");
      return lines[2] === "    return balance - price;" ? 0 : lines.filter((line, index) => line !== TS.split("\n")[index]).length > 0 && lines[1] === TS.split("\n")[1] && lines[4] === TS.split("\n")[4] ? 1 : 0;
    });
    expect(result.ran).toBe(true);
    expect(result.survivors.length).toBeGreaterThan(0);
    expect(result.caught + result.survivors.length).toBe(result.counted);
    for (const survivor of result.survivors) {
      expect(survivor.path).toBe("src/billing.ts");
      expect(survivor.line).toBeGreaterThan(0);
      expect(survivorSentence(survivor)).toMatch(/^(Changing `[^`]+` to `[^`]+`|Negating an if condition|Changing a value) on src\/billing\.ts:\d+ was not caught by any test$/u);
    }
  });

  it("plants at most 8 mistakes in a large change, and runs the tests once per mistake (plus two clean controls)", async () => {
    const big = Array.from({ length: 40 }, (_, index) => `if (value${index} > ${index + 2}) { total = total + ${index}; }`).join("\n") + "\n";
    const f = await repo({ "README.md": "x\n" }, { "src/big.ts": big });
    const { result, seen } = await run(f, ["src/big.ts"], async (read) => ((await read("src/big.ts")) === big ? 0 : 1));
    expect(result.ran).toBe(true);
    expect(result.counted).toBe(MUTATION_AUTO_MAX_MUTANTS);
    const testRuns = seen.filter((entry) => entry.executable === "npm");
    expect(testRuns.length).toBe(MUTATION_AUTO_MAX_MUTANTS + 2);
  });

  it("changes only the lines the change touched", async () => {
    const base = "const a = 1 > 0;\nconst b = 2 > 1;\nconst c = 3 > 2;\n";
    const next = "const a = 1 > 0;\nconst b = 2 > 1;\nconst c = 9 > 2;\n";
    const f = await repo({ "src/lines.ts": base }, { "src/lines.ts": next });
    const changed: number[] = [];
    await run(f, ["src/lines.ts"], async (read) => {
      const lines = (await read("src/lines.ts")).split("\n");
      lines.forEach((line, index) => { if (line !== next.split("\n")[index]) changed.push(index + 1); });
      return lines.join("\n") === next ? 0 : 1;
    });
    expect(changed.length).toBeGreaterThan(0);
    expect(new Set(changed)).toEqual(new Set([3]));
  });
});

describe("every way of not running ends as fixed words", () => {
  it("a file type it cannot change safely: Not run, unsupported, and no test ran", async () => {
    const f = await repo({ "README.md": "x\n" }, { "lib/value.rb": "if a > b then 1 else 2 end\n" });
    const { result, seen } = await run(f, [], async () => 0);
    expect(result).toMatchObject({ ran: false, reason: "unsupported", counted: 0 });
    expect(MUTATION_WORDS[result.reason!]).toBe("Not run: unsupported file type");
    expect(seen).toEqual([]);
  });

  it("tests that fail on an untouched copy say nothing about the planted mistakes", async () => {
    const f = await repo({ "README.md": "x\n" }, { "src/billing.ts": TS });
    const { result } = await run(f, ["src/billing.ts"], async () => 1);
    expect(result).toMatchObject({ ran: false, reason: "baselineFailed", survivors: [] });
  });

  it("tests that fail by chance (the second clean copy fails) are not read as catches", async () => {
    const f = await repo({ "README.md": "x\n" }, { "src/billing.ts": TS });
    let clean = 0;
    const { result } = await run(f, ["src/billing.ts"], async (read) => {
      if ((await read("src/billing.ts")) === TS) { clean += 1; return clean === 1 ? 0 : 1; }
      return 1;
    });
    expect(result).toMatchObject({ ran: false, reason: "unstable" });
  });

  it("no test command: Not run, no test command found", async () => {
    const f = await repo({ "README.md": "x\n" }, { "src/billing.ts": TS });
    const { result } = await run(f, ["src/billing.ts"], async () => 0, {}, []);
    expect(result).toMatchObject({ ran: false, reason: "noTestCommand" });
  });

  it("no changed line it can safely change", async () => {
    const f = await repo({ "README.md": "x\n" }, { "src/words.ts": "// only a comment\nconst text = \"plain words\";\n" });
    const { result } = await run(f, ["src/words.ts"], async () => 0);
    expect(result).toMatchObject({ ran: false, reason: "noMutants" });
  });

  it("a change to tests only plants nothing", async () => {
    const f = await repo({ "README.md": "x\n" }, { "tests/billing.test.ts": "expect(a > b).toBe(true);\n" });
    const { result } = await run(f, [], async () => 0);
    expect(result).toMatchObject({ ran: false, reason: "noMutants" });
  });

  it("a scratch folder inside the repository is refused", async () => {
    const f = await repo({ "README.md": "x\n" }, { "src/billing.ts": TS });
    await mkdir(join(f.directory, ".scratch"));
    const { result, seen } = await run(f, [], async () => 0, { scratchRoot: join(f.directory, ".scratch") });
    expect(result).toMatchObject({ ran: false, reason: "noSafePlace" });
    expect(seen).toEqual([]);
  });

  it("running out of time after some mistakes gave results keeps those results", async () => {
    const big = Array.from({ length: 12 }, (_, index) => `if (value${index} > ${index + 2}) { total = total + ${index}; }`).join("\n") + "\n";
    const f = await repo({ "README.md": "x\n" }, { "src/big.ts": big });
    let ticks = 0;
    const clock = () => (ticks += 1) * 1_000;
    const { result } = await run(f, ["src/big.ts"], async (read) => ((await read("src/big.ts")) === big ? 0 : 1), { clock, totalMs: 40_000 });
    // The fake clock moves a second per read: the run stops early, either with the results it had or with "ran out of time".
    expect(result.ran ? result.counted : MUTATION_WORDS[result.reason!]).toSatisfy((value: unknown) => typeof value === "number" ? value > 0 : value === "Not run: the check ran out of time");
  });
});

describe("the candidate is never touched", () => {
  it("the candidate reads exactly the same after the run, and the scratch folder is empty", async () => {
    const f = await repo({ "README.md": "x\n" }, { "src/billing.py": PY });
    const before = await snapshotCandidate(f.directory);
    const { result } = await run(f, ["src/billing.py"], async (read) => ((await read("src/billing.py")) === PY ? 0 : 1));
    expect(result.ran).toBe(true);
    expect(await snapshotCandidate(f.directory)).toEqual(before);
    expect(await readFile(join(f.directory, "src/billing.py"), "utf8")).toBe(PY);
    expect(await readdir(f.scratchRoot)).toEqual([]);
  });

  it("a runner that writes the candidate makes the result untrusted", async () => {
    const f = await repo({ "README.md": "x\n" }, { "src/billing.ts": TS });
    const { result } = await run(f, ["src/billing.ts"], async () => { await writeFile(join(f.directory, "src/billing.ts"), "tampered\n"); return 1; });
    expect(result.ran).toBe(false);
    expect(result.trustedAfter).toBe(false);
  });
});

// Review of #1852 (after the split of runAutoMutation): a copy whose runner did not settle is never removed by the engine (the caller quarantines or sweeps it), and a stop that could not be confirmed reaches the caller unchanged.
describe("a copy whose runner did not settle is left for the caller", () => {
  const unconfirmed = () => Object.assign(new Error("the stop could not be confirmed"), { name: "RunnerKillUnconfirmedError" });
  /** Every file under the scratch folder, as paths relative to it. */
  const leftIn = async (root: string): Promise<string[]> => (await readdir(root, { recursive: true })).map(String);

  it("an unconfirmed stop on a planted mistake is rethrown unchanged, its copy is kept, and the candidate is untouched", async () => {
    const f = await repo({ "README.md": "x\n" }, { "src/billing.ts": TS });
    const before = await snapshotCandidate(f.directory);
    let calls = 0;
    const thrown = unconfirmed();
    await expect(run(f, ["src/billing.ts"], async () => { calls += 1; if (calls === 2) throw thrown; return 0; })).rejects.toBe(thrown);
    // The control ran and was discarded; the planted mistake's copy is still there for the quarantine.
    expect((await leftIn(f.scratchRoot)).some((path) => path.endsWith("src/billing.ts"))).toBe(true);
    expect(await snapshotCandidate(f.directory)).toEqual(before);
  });

  it("a test run that timed out keeps its copy (its child may still write it), and the run says it ran out of time", async () => {
    const f = await repo({ "README.md": "x\n" }, { "src/billing.ts": TS });
    let calls = 0;
    const seen: string[] = [];
    const result = await runAutoMutation({
      repositories: [f.repository], commands: [[npmTest]], scratchRoot: f.scratchRoot, seed: f.repository.candidateTreeSha,
      runners: (directory): CheckRunners => ({
        runProjectCommand: async () => { seen.push(directory); calls += 1; return { exitCode: 0, timedOut: calls === 2, stdout: "", stderr: "" }; },
        runAgentCommand: async () => { throw new Error("none"); },
      }),
    });
    expect(result).toMatchObject({ ran: false, reason: "timedOut" });
    const kept = await leftIn(f.scratchRoot);
    // The control's copy was removed; the timed-out one was not.
    expect(kept.some((path) => path.endsWith("src/billing.ts"))).toBe(true);
    expect(kept.filter((path) => path.endsWith("src/billing.ts"))).toHaveLength(1);
    expect(seen).toHaveLength(2);
  });

  it("a syntax check that timed out keeps its copy too", async () => {
    const f = await repo({ "README.md": "x\n" }, { "src/billing.py": PY });
    const result = await runAutoMutation({
      repositories: [f.repository], commands: [[npmTest]], scratchRoot: f.scratchRoot, seed: f.repository.candidateTreeSha,
      runners: (): CheckRunners => ({
        runProjectCommand: async (command) => ({ exitCode: 0, timedOut: command.executable === "python3", stdout: "", stderr: "" }),
        runAgentCommand: async () => { throw new Error("none"); },
      }),
    });
    expect(result).toMatchObject({ ran: false, reason: "timedOut" });
    expect((await leftIn(f.scratchRoot)).some((path) => path.endsWith("src/billing.py"))).toBe(true);
  });
});

describe("which tests run", () => {
  it("narrows a known runner to the tests that belong to the changed files, and runs the whole command otherwise", async () => {
    const f = await repo({ "tests/other.test.ts": "import { x } from '../src/other';\n" }, { "src/billing.ts": TS, "tests/billing.test.ts": "import { charge } from '../src/billing';\n" });
    const vitest: ProjectCommand = { cwd: ".", executable: "npx", args: ["vitest", "run"], timeoutSeconds: 60 };
    const { seen } = await run(f, ["src/billing.ts"], async (read) => ((await read("src/billing.ts")) === TS ? 0 : 1), {}, [vitest]);
    const runs = seen.filter((entry) => entry.executable === "npx");
    expect(runs.length).toBeGreaterThan(0);
    for (const entry of runs) expect(entry.args).toEqual(["vitest", "run", "tests/billing.test.ts"]);
    // A package-manager script cannot be narrowed: the project's own command runs as it is.
    const { seen: whole } = await run(await repo({ "README.md": "x\n" }, { "src/billing.ts": TS, "tests/billing.test.ts": "import '../src/billing';\n" }), [], async () => 0, {}, [npmTest]);
    for (const entry of whole.filter((item) => item.executable === "npm")) expect(entry.args).toEqual(["test"]);
  });

  it("finds a test by its name or by what it imports, and nothing when none belongs", async () => {
    const f = await repo({ "README.md": "x\n" }, { "src/billing.ts": TS, "tests/by-name/billing.test.ts": "it('x', () => {});\n", "tests/by-import.test.ts": "import { charge } from '../src/billing';\n", "tests/unrelated.test.ts": "import { x } from '../src/other';\n" });
    expect(await relatedTestFiles(f.repository, ["src/billing.ts"], () => undefined)).toEqual(["tests/by-import.test.ts", "tests/by-name/billing.test.ts"]);
    expect(await relatedTestFiles(f.repository, ["src/nothing-like-it.ts"], () => undefined)).toBeUndefined();
  });

  it("scopes pytest, jest, vitest and go test, and refuses an argument that could be an option", () => {
    const command = (executable: string, args: string[]): ProjectCommand => ({ cwd: ".", executable, args, timeoutSeconds: 60 });
    expect(scopedTestCommand(command("pytest", ["-q"]), ["tests/test_billing.py"])?.args).toEqual(["-q", "tests/test_billing.py"]);
    expect(scopedTestCommand(command("python3", ["-m", "pytest"]), ["tests/test_billing.py"])?.args).toEqual(["-m", "pytest", "tests/test_billing.py"]);
    expect(scopedTestCommand(command("npx", ["jest"]), ["a.test.ts"])?.args).toEqual(["jest", "a.test.ts"]);
    expect(scopedTestCommand(command("go", ["test", "./..."]), ["billing/billing_test.go"])?.args).toEqual(["test", "./billing"]);
    expect(scopedTestCommand(command("npm", ["test"]), ["a.test.ts"])).toBeUndefined();
    expect(scopedTestCommand(command("pytest", []), ["--rootdir=/etc"])).toBeUndefined();
    expect(scopedTestCommand({ ...command("pytest", []), cwd: "service" }, ["other/test_a.py"])).toBeUndefined();
    expect(scopedTestCommand({ ...command("pytest", []), cwd: "service" }, ["service/tests/test_a.py"])?.args).toEqual(["tests/test_a.py"]);
  });

  it("keeps each repository's own test commands, with the directory made relative to it", () => {
    const readiness: ProjectCommand[] = [
      { cwd: "api", executable: "pytest", args: [], timeoutSeconds: 60 }, { cwd: "api/sub", executable: "npm", args: ["test"], timeoutSeconds: 60 },
      { cwd: "web", executable: "npm", args: ["test"], timeoutSeconds: 60 }, { cwd: "api", executable: "npm", args: ["run", "lint"], timeoutSeconds: 60 }, { cwd: ".", executable: "make", args: ["test"], timeoutSeconds: 60 },
    ];
    expect(testCommandsOf(readiness, "api").map((command) => [command.cwd, command.executable])).toEqual([[".", "pytest"], ["sub", "npm"]]);
    expect(testCommandsOf(readiness, "web").map((command) => command.cwd)).toEqual(["."]);
    expect(testCommandsOf(readiness, ".").length).toBe(4);
  });
});

describe("the facts the decision reads come from the candidate's own files", () => {
  it("counts added code lines, added assertions and the added text, never from an agent's account", async () => {
    const base = { "src/billing.ts": "export const a = 1;\n", "tests/billing.test.ts": "it('x', () => {});\n" };
    const next = {
      "src/billing.ts": "export const a = 1;\n// a comment\nexport function refund(id: string) {\n  return charge(id, -1);\n}\n",
      "tests/billing.test.ts": "it('x', () => {});\nit('y', () => { expect(refund('a')).toBe(1); });\n",
    };
    const f = await repo(base, next);
    const facts = await readMutationFacts([f.repository]);
    const code = facts.find((file) => file.path === "src/billing.ts")!;
    const spec = facts.find((file) => file.path === "tests/billing.test.ts")!;
    expect(code).toMatchObject({ addedCodeLines: 3, addedAssertions: 0 });
    expect(code.addedText).toContain("refund");
    expect(spec).toMatchObject({ addedCodeLines: 0, addedAssertions: 1 });
    expect(spec.addedText).toBeUndefined();
  });
});

// ---- the hook: the decision, the one extra turn, the report

const survivorOf = (line: number) => ({ path: "src/billing.ts", line, operator: "comparison" as const, original: ">", replacement: ">=" });
const ranResult = (caught: number, counted: number, survivors: AutoMutationResult["survivors"]): AutoMutationResult => ({ ran: true, caught, counted, survivors, trustedAfter: true });
const riskyFacts: MutationChangeFile[] = [{ path: "src/billing/invoice.ts", addedCodeLines: 4, addedAssertions: 0, addedText: "const total = a + b;" }];
const lowRiskFacts: MutationChangeFile[] = [{ path: "src/ui/Button.tsx", addedCodeLines: 2, addedAssertions: 0, addedText: "const label = props.label;" }];
const DIGEST = "d".repeat(64);

function hookWith(results: AutoMutationResult[], facts: MutationChangeFile[], payload: Parameters<typeof createAutoMutationHook>[0]["payload"] = { setting: "auto" }) {
  const calls: number[] = [];
  const hook = createAutoMutationHook({ payload, readFacts: async () => facts, run: async (timeLeft) => { calls.push(timeLeft); return results[Math.min(calls.length - 1, results.length - 1)]!; } });
  return { hook, calls };
}

describe("the hook", () => {
  it("a low-risk change is skipped as Not needed and plants nothing", async () => {
    const { hook, calls } = hookWith([ranResult(1, 1, [])], lowRiskFacts);
    expect(await hook.afterChecks({ candidate: "c1", timeLeftMs: 600_000 })).toBeUndefined();
    expect(calls).toEqual([]);
    expect(hook.report("c1", DIGEST)).toMatchObject({ status: "skipped", sentence: "Not needed: low-risk change", counted: 0, extraTurn: false });
  });

  it("not enough budget left: Skipped, nothing planted", async () => {
    const { hook, calls } = hookWith([ranResult(1, 1, [])], riskyFacts, { setting: "auto", remainingUsd: 0.05, expectedExtraUsd: 0.4 });
    expect(await hook.afterChecks({ candidate: "c1", timeLeftMs: 600_000 })).toBeUndefined();
    expect(calls).toEqual([]);
    expect(hook.report("c1", DIGEST)).toMatchObject({ status: "skipped", sentence: "Skipped: not enough budget left" });
    const short = hookWith([ranResult(1, 1, [])], riskyFacts);
    await short.hook.afterChecks({ candidate: "c1", timeLeftMs: 5_000 });
    expect(short.hook.report("c1", DIGEST)?.sentence).toBe("Skipped: not enough budget left");
  });

  it("survivors give the builder exactly ONE extra turn, the check runs once more, and what still survives is reported, never a pause", async () => {
    const first = ranResult(5, 8, [survivorOf(10), survivorOf(11), survivorOf(12)]);
    const second = ranResult(6, 8, [survivorOf(10), survivorOf(11)]);
    const { hook, calls } = hookWith([first, second, second], riskyFacts);
    const turn = await hook.afterChecks({ candidate: "c1", timeLeftMs: 600_000 });
    expect(turn?.feedback).toContain("Changing `>` to `>=` on src/billing.ts:10 was not caught by any test");
    expect(turn?.feedback).toContain("one more turn");
    expect(calls.length).toBe(1);
    // The builder changed the tests: the next settle runs the check once more.
    expect(await hook.afterChecks({ candidate: "c2", timeLeftMs: 600_000 })).toBeUndefined();
    expect(calls.length).toBe(2);
    const report = hook.report("c2", DIGEST)!;
    expect(report).toMatchObject({ status: "ran", sentence: "6 of 8 planted mistakes caught", caught: 6, counted: 8, extraTurn: true, triggers: ["risky_area"] });
    expect(report.survivors).toEqual([survivorSentence(survivorOf(10)), survivorSentence(survivorOf(11))]);
    // A third settle never gives a third turn and never plants again.
    expect(await hook.afterChecks({ candidate: "c3", timeLeftMs: 600_000 })).toBeUndefined();
    expect(calls.length).toBe(3);
  });

  it("no survivors: no extra turn at all", async () => {
    const { hook, calls } = hookWith([ranResult(8, 8, [])], riskyFacts);
    expect(await hook.afterChecks({ candidate: "c1", timeLeftMs: 600_000 })).toBeUndefined();
    expect(calls.length).toBe(1);
    expect(hook.report("c1", DIGEST)).toMatchObject({ status: "ran", sentence: mutationRanSentence(8, 8), survivors: [], extraTurn: false });
  });

  it("a run that could not happen is reported with its fixed words and gives no turn", async () => {
    const { hook } = hookWith([{ ran: false, reason: "unsupported", caught: 0, counted: 0, survivors: [], trustedAfter: true }], riskyFacts);
    expect(await hook.afterChecks({ candidate: "c1", timeLeftMs: 600_000 })).toBeUndefined();
    expect(hook.report("c1", DIGEST)).toMatchObject({ status: "not_run", sentence: "Not run: unsupported file type" });
  });

  it("a fault in the check is a diagnostic and Not run, never a failure of the task", async () => {
    const messages: string[] = [];
    const hook = createAutoMutationHook({ payload: { setting: "always" }, readFacts: async () => lowRiskFacts, run: async () => { throw new Error("disk is full"); }, onDiagnostic: (message) => messages.push(message) });
    expect(await hook.afterChecks({ candidate: "c1", timeLeftMs: 600_000 })).toBeUndefined();
    expect(messages.join("\n")).toContain("disk is full");
    expect(hook.report("c1", DIGEST)).toMatchObject({ status: "not_run", sentence: MUTATION_WORDS.unreadable });
  });

  it("Always plants for a change nothing about makes risky; a report is only for the code it was made for", async () => {
    const { hook, calls } = hookWith([ranResult(2, 2, [])], lowRiskFacts, { setting: "always" });
    await hook.afterChecks({ candidate: "c1", timeLeftMs: 600_000 });
    expect(calls.length).toBe(1);
    expect(hook.report("c1", DIGEST)).toMatchObject({ triggers: ["always"] });
    expect(hook.report("other", DIGEST)).toBeUndefined();
    expect(hook.report("c1", undefined)).toBeUndefined();
    expect(hook.report(undefined, DIGEST)).toBeUndefined();
  });

  it("the plan or the reviewer's high-risk rating is a trigger of its own", async () => {
    const { hook, calls } = hookWith([ranResult(1, 1, [])], lowRiskFacts, { setting: "auto", ratedHighRisk: true });
    await hook.afterChecks({ candidate: "c1", timeLeftMs: 600_000 });
    expect(calls.length).toBe(1);
    expect(hook.report("c1", DIGEST)?.triggers).toEqual(["rated_high_risk"]);
  });
});

// ---- the settle: the extension gives the one extra turn, apart from the regression one


describe("the verification extension with the hook", () => {
  const recorder = { settled: async () => undefined, observeCall: async () => undefined, observe: () => undefined, observeExecutionEnd: () => undefined, observeTurnEnd: () => undefined } as unknown as VerificationOptions["recorder"];
  const pi = () => {
    const handlers = new Map<string, (event: unknown, context: unknown) => unknown>();
    return { api: { on: (name: string, handler: (event: unknown, context: unknown) => unknown) => { handlers.set(name, handler); } }, settle: () => handlers.get("agent_before_settle")!({ outcome: "completed", entries: [] }, { signal: new AbortController().signal }) as Promise<{ continue?: boolean; entries?: Array<{ customType?: string; content?: string }> }> };
  };
  const test: ProjectCommand = { cwd: ".", executable: "npm", args: ["test"], timeoutSeconds: 60 };
  function setup(exitCodes: number[], hook: ReturnType<typeof hookWith>["hook"] | undefined, source: "project" | "agent_commands" = "project") {
    let call = 0;
    const reports: Array<{ status: string; extraTry: string }> = [];
    const extension = verificationExtension({
      plan: () => (source === "project" ? { source, readiness: [test], projectBefore: ["passed" as const] } : { source: "none" as const }),
      runners: { runProjectCommand: async () => ({ exitCode: exitCodes[Math.min(call++, exitCodes.length - 1)]!, timedOut: false, stdout: "", stderr: "" }), runAgentCommand: async () => { throw new Error("none"); } },
      budgetMs: () => 600_000, signal: new AbortController().signal, recorder, onReport: (report) => { reports.push(report); },
      ...(hook === undefined ? {} : { mutation: hook }),
    });
    const fake = pi();
    (extension as unknown as { factory: (api: unknown) => void }).factory(fake.api);
    return { fake, reports };
  }

  it("passing checks with survivors: one extra turn with the survivors, a verified report in between, then the final report", async () => {
    const { hook, calls } = hookWith([ranResult(5, 8, [survivorOf(10)]), ranResult(7, 8, [survivorOf(10)])], riskyFacts);
    const { fake, reports } = setup([0], hook);
    const first = await fake.settle();
    expect(first.continue).toBe(true);
    expect(first.entries?.at(-1)?.customType).toBe(MUTATION_MESSAGE_TYPE);
    expect(first.entries?.at(-1)?.content).toContain("on src/billing.ts:10 was not caught by any test");
    // The verified round already stands as the report, should the extra turn never settle.
    expect(reports).toEqual([expect.objectContaining({ status: "verified" })]);
    const second = await fake.settle();
    expect(second.continue).toBeUndefined();
    expect(reports).toHaveLength(2);
    expect(calls.length).toBe(2);
    // No third turn, however many times it settles.
    expect((await fake.settle()).continue).toBeUndefined();
  });

  it("a regression is the checks' extra turn, never the planted mistakes': nothing is planted for a failing round", async () => {
    const { hook, calls } = hookWith([ranResult(5, 8, [survivorOf(10)])], riskyFacts);
    const { fake } = setup([1], hook);
    const first = await fake.settle();
    expect(first.continue).toBe(true);
    expect(first.entries?.at(-1)?.customType).not.toBe(MUTATION_MESSAGE_TYPE);
    expect(calls).toEqual([]);
  });

  it("without the hook, or with no project checks, the extension is as it was", async () => {
    const without = setup([0], undefined);
    expect((await without.fake.settle()).continue).toBeUndefined();
    expect(without.reports).toHaveLength(1);
    const { hook, calls } = hookWith([ranResult(1, 1, [])], riskyFacts);
    const none = setup([0], hook, "agent_commands");
    await none.fake.settle();
    expect(calls).toEqual([]);
  });
});
