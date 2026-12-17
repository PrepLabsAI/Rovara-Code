// Batch P, P1: a tiny test runner over a real workspace, with a structured report, for the old-code sides (C for every check, BH in B's place, D5). Test support only.
//
// Files it reads:
//   tests/<name>.test.js   one line per test: `T <test> <symbol> <value>` (passes when src/code.js says `<symbol>=<value>`, FAILS by an assertion otherwise), `S <test>` (an unrelated test that always fails: a missing secret),
//                          `E <test>` (a test that always ERRORS: an exception, not an assertion), `X <test> <symbol> <value>` (passes like `T`, but ERRORS instead of failing an assertion otherwise). A `T` line whose symbol src/code.js does not have makes the whole FILE fail to load (an import error: no test of it runs).
//   src/code.js            lines `<symbol>=<value>`.
//   package.json           `scripts`: `npm run <script>` runs the script's `node --test ...` words; a missing script is npm's "Missing script" with no report.
// `node --test [files...]` runs the files named, or every tests/*.test.js. Report ids are `file::test` (`ids: "file"`) or `test::<test>` (`ids: "bare"`: node:test names its classname `test`, never the file).
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { CommandRunReport, ProjectCommand } from "../../packages/contracts/src/index.js";
import type { CheckRunners } from "../../packages/worker/src/verification/checks.js";

type Status = "passed" | "failed" | "error";

const readOr = (path: string): Promise<string | undefined> => readFile(path, "utf8").catch(() => undefined);

async function testWordsOf(root: string, command: ProjectCommand): Promise<string[] | undefined> {
  if (command.executable === "node") return command.args.filter((word) => word !== "--test");
  if (command.executable !== "npm" || command.args[0] !== "run") return undefined;
  const pkg = await readOr(join(root, command.cwd, "package.json"));
  const script = pkg === undefined ? undefined : (JSON.parse(pkg) as { scripts?: Record<string, string> }).scripts?.[command.args[1] ?? ""];
  if (script === undefined) return undefined;
  return script.split(/\s+/u).filter((word) => word !== "node" && word !== "--test");
}

export interface FakeRun { command: ProjectCommand; files: string[] }

/** The runners (with `lastReport`), and every command they ran. */
export function sidesRunner(root: string, options: { ids: "file" | "bare" } = { ids: "file" }): CheckRunners & { lastReport: () => CommandRunReport | undefined; calls: FakeRun[] } {
  let last: CommandRunReport | undefined;
  const calls: FakeRun[] = [];
  return {
    calls,
    lastReport: () => last,
    async runProjectCommand(command) {
      const words = await testWordsOf(root, command);
      if (words === undefined) { last = { state: "none", reason: "not_written" }; calls.push({ command, files: [] }); return { exitCode: 1, timedOut: false, stdout: "", stderr: "npm ERR! Missing script" }; }
      const folder = join(root, command.cwd);
      const files = words.length > 0 ? words : (await readdir(join(folder, "tests")).catch(() => [] as string[])).filter((name) => name.endsWith(".test.js")).sort().map((name) => `tests/${name}`);
      calls.push({ command, files });
      const code = new Map(((await readOr(join(folder, "src/code.js"))) ?? "").split("\n").filter((line) => line.includes("=")).map((line) => line.split("=") as [string, string]));
      const tests: Array<{ id: string; status: Status }> = [];
      const out: string[] = [];
      let missingFile = false;
      // The report's bytes depend on the files it ran (as a real report's timings and messages do), so two sides' reports are the same bytes only when they ran the same files.
      const seen: string[] = [];
      for (const file of files) {
        const text = await readOr(join(folder, file));
        seen.push(text ?? "");
        if (text === undefined) { missingFile = true; out.push(`Error: Cannot find module '${file}'`); continue; }
        const lines = text.split("\n").map((line) => line.trim().split(/\s+/u)).filter((parts) => ["T", "S", "E", "X"].includes(parts[0] ?? ""));
        const missing = lines.find((parts) => (parts[0] === "T" || parts[0] === "X") && !code.has(parts[2]!));
        if (missing !== undefined) {
          tests.push({ id: file, status: "error" });
          out.push(`SyntaxError: The requested module '../src/code.js' does not provide an export named '${missing[2]!}'`);
          continue;
        }
        for (const parts of lines) {
          const id = options.ids === "file" ? `${file}::${parts[1]!}` : `test::${parts[1]!}`;
          const status: Status = parts[0] === "S" ? "failed" : parts[0] === "E" ? "error" : code.get(parts[2]!) === parts[3] ? "passed" : parts[0] === "X" ? "error" : "failed";
          if (status === "failed") out.push(`not ok - ${parts[1]!}\n  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal`);
          if (status === "error") out.push(`not ok - ${parts[1]!}\n  TypeError: Cannot read properties of undefined (reading 'x')`);
          tests.push({ id, status });
        }
      }
      const totals = { passed: tests.filter((t) => t.status === "passed").length, failed: tests.filter((t) => t.status === "failed").length, skipped: 0, error: tests.filter((t) => t.status === "error").length };
      const ordered = [...tests.filter((t) => t.status !== "passed"), ...tests.filter((t) => t.status === "passed")];
      last = missingFile && tests.length === 0 ? { state: "none", reason: "not_written" }
        : { state: "read", kind: "junit", source: "rovara_flag", totals, tests: ordered, truncated: false, digest: createHash("sha256").update(JSON.stringify([command.args, ordered, seen])).digest("hex") };
      const failed = missingFile || totals.failed + totals.error > 0;
      return { exitCode: failed ? 1 : 0, timedOut: false, stdout: failed ? out.join("\n") : `${files.map((file) => `# ${file}`).join("\n")}\n# pass ${String(totals.passed)}\n`, stderr: "" };
    },
    async runAgentCommand(): Promise<never> { throw new Error("no agent commands"); },
  };
}
