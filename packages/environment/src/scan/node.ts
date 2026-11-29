// Node: the package manager's install line (by lockfile) and the package.json scripts that verify code. Moved from the worker's env-detect/node.ts (its test-service seed logic stayed there).
import { parseCommandLine } from "@agentx/contracts";
import { findLine } from "../reader.js";
import type { BuildDetector } from "./types.js";

const LOCKS: ReadonlyArray<{ file: string; manager: "npm" | "pnpm" | "yarn"; line: string }> = [
  { file: "package-lock.json", manager: "npm", line: "npm ci" },
  { file: "pnpm-lock.yaml", manager: "pnpm", line: "pnpm install --frozen-lockfile" },
  { file: "yarn.lock", manager: "yarn", line: "yarn install --frozen-lockfile" },
];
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
  try {
    const parsed = JSON.parse(text) as { scripts?: unknown };
    if (parsed.scripts !== null && typeof parsed.scripts === "object" && !Array.isArray(parsed.scripts)) scripts = parsed.scripts as Record<string, unknown>;
  } catch {
    return { notes: ["package.json could not be read as JSON."] };
  }
  const command = (line: string, timeoutSeconds: number) => parseCommandLine(line, cwd, timeoutSeconds);
  const lock = LOCKS.find((candidate) => repo.paths.includes(candidate.file));
  const manager = lock?.manager ?? "npm";
  const found: { setupCommands: NonNullable<Awaited<ReturnType<BuildDetector>>["setupCommands"]>; checks: NonNullable<Awaited<ReturnType<BuildDetector>>["checks"]>; notes: string[] } = { setupCommands: [], checks: [], notes: [] };
  found.setupCommands.push({ value: command(lock?.line ?? "npm install", 900), source: { path: lock?.file ?? "package.json", line: 1 } });
  for (const entry of SCRIPTS) {
    const name = entry.names.find((candidate) => typeof scripts[candidate] === "string" && (scripts[candidate]).trim() !== "" && SAFE_SCRIPT.test(candidate));
    if (name === undefined) continue;
    if (entry.kind === "test" && NPM_PLACEHOLDER.test(scripts[name] as string)) continue;
    const line = findLine(text, new RegExp(`"${name.replace(/[:]/gu, "\\:")}"\\s{0,40}:`, "u")) ?? 1;
    found.checks.push({ value: { id: entry.id, label: entry.label, kind: entry.kind, command: command(manager === "npm" ? `npm run ${name}` : `${manager} ${name}`, 1_800) }, source: { path: "package.json", line } });
  }
  if (found.checks.some((check) => check.value.kind === "test")) found.notes.push("The test script writes no report file Rovara knows of; counts come from the exit code unless the maintainer sets a report path.");
  return found;
};
