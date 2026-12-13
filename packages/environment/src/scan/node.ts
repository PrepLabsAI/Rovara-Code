// Node: the package manager's install line (by lockfile) and the package.json scripts that verify code. Moved from the worker's env-detect/node.ts (its test-service seed logic stayed there).
import { parseCommandLine } from "@agentx/contracts";
import { findLine } from "../reader.js";
import type { BuildDetector } from "./types.js";

const LOCKS: ReadonlyArray<{ file: string; manager: NodeManagerName }> = [
  { file: "package-lock.json", manager: "npm" },
  { file: "pnpm-lock.yaml", manager: "pnpm" },
  { file: "yarn.lock", manager: "yarn" },
  { file: "bun.lock", manager: "bun" },
  { file: "bun.lockb", manager: "bun" },
];
type NodeManagerName = "npm" | "pnpm" | "yarn" | "bun";

/**
 * The package manager a repository uses and the words that run it. The lock file names it (else `packageManager` in package.json, else npm). When `packageManager` declares pnpm or yarn, the line goes through Node's own
 * `corepack`, which fetches the exact version declared (the image has Yarn 1 only, and a no-setup task's shims, `detected-install.ts`, are corepack's too); without a declaration the plain `pnpm` or `yarn` is used as before.
 * Yarn Berry (2 and later: declared, a `.yarnrc.yml`, or a `__metadata:` lock) installs with `--immutable`, its frozen install. bun is in the image. Shared with the app start (`profile/app-start.ts`), so a start line and an
 * install line agree.
 */
export interface NodeManager {
  manager: NodeManagerName;
  /** The lock file that named it, when one did. */
  lock: string | undefined;
  install: string;
  /** The line that runs a package.json script. */
  run: (script: string) => string;
}
export async function nodeManagerOf(repo: { paths: readonly string[]; read: (path: string) => Promise<string | undefined> }, packageJson: { packageManager?: unknown }): Promise<NodeManager> {
  const lock = LOCKS.find((candidate) => repo.paths.includes(candidate.file));
  const declared = typeof packageJson.packageManager === "string" ? /^(npm|pnpm|yarn|bun)@(\d{1,3})\./u.exec(packageJson.packageManager) : null;
  const manager = lock?.manager ?? (declared?.[1] as NodeManagerName | undefined) ?? "npm";
  const agrees = declared?.[1] === manager;
  const through = agrees && (manager === "pnpm" || manager === "yarn") ? `corepack ${manager}` : manager;
  const berry = manager === "yarn" && ((agrees ? Number(declared[2]) : 1) >= 2 || repo.paths.includes(".yarnrc.yml") || (repo.paths.includes("yarn.lock") && /^__metadata:/mu.test((await repo.read("yarn.lock")) ?? "")));
  const installs: Record<NodeManagerName, string> = {
    npm: lock === undefined ? "npm install" : "npm ci", pnpm: `${through} install --frozen-lockfile`, yarn: `${through} install ${berry ? "--immutable" : "--frozen-lockfile"}`, bun: "bun install --frozen-lockfile",
  };
  return { manager, lock: lock?.file, install: installs[manager], run: (script) => (manager === "npm" ? `npm run ${script}` : manager === "bun" ? `bun run ${script}` : `${through} ${script}`) };
}
const SCRIPTS: ReadonlyArray<{ names: readonly string[]; id: string; label: string; kind: "test" | "lint" | "typecheck" | "build" }> = [
  { names: ["test", "test:unit"], id: "unit", label: "Tests", kind: "test" },
  { names: ["lint"], id: "lint", label: "Lint", kind: "lint" },
  { names: ["typecheck", "type-check", "tsc"], id: "typecheck", label: "Type check", kind: "typecheck" },
  { names: ["build"], id: "build", label: "Build", kind: "build" },
];
const SAFE_SCRIPT = /^[A-Za-z0-9:_-]{1,60}$/u;
const NPM_PLACEHOLDER = /no test specified/u;

export const detectNodeBuild: BuildDetector = async ({ repo, cwd }) => {
  if (!repo.paths.includes("package.json")) return {};
  const text = await repo.read("package.json");
  if (text === undefined) return {};
  let scripts: Record<string, unknown> = {};
  let parsed: { scripts?: unknown; packageManager?: unknown };
  try {
    parsed = JSON.parse(text) as { scripts?: unknown; packageManager?: unknown };
    if (parsed.scripts !== null && typeof parsed.scripts === "object" && !Array.isArray(parsed.scripts)) scripts = parsed.scripts as Record<string, unknown>;
  } catch {
    return { notes: ["package.json could not be read as JSON."] };
  }
  const command = (line: string, timeoutSeconds: number) => parseCommandLine(line, cwd, timeoutSeconds);
  const tool = await nodeManagerOf(repo, parsed);
  const found: { setupCommands: NonNullable<Awaited<ReturnType<BuildDetector>>["setupCommands"]>; checks: NonNullable<Awaited<ReturnType<BuildDetector>>["checks"]>; notes: string[] } = { setupCommands: [], checks: [], notes: [] };
  found.setupCommands.push({ value: command(tool.install, 900), source: { path: tool.lock ?? "package.json", line: 1 } });
  for (const entry of SCRIPTS) {
    const name = entry.names.find((candidate) => typeof scripts[candidate] === "string" && (scripts[candidate]).trim() !== "" && SAFE_SCRIPT.test(candidate));
    if (name === undefined) continue;
    if (entry.kind === "test" && NPM_PLACEHOLDER.test(scripts[name] as string)) continue;
    const line = findLine(text, new RegExp(`"${name.replace(/[:]/gu, "\\:")}"\\s{0,40}:`, "u")) ?? 1;
    found.checks.push({ value: { id: entry.id, label: entry.label, kind: entry.kind, command: command(tool.run(name), 1_800) }, source: { path: "package.json", line } });
  }
  if (found.checks.some((check) => check.value.kind === "test")) found.notes.push("The test script writes no report file Rovara knows of; counts come from the exit code unless the maintainer sets a report path.");
  return found;
};
