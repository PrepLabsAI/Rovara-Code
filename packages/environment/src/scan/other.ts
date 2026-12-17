// Rust, Ruby, PHP, .NET and make: the install and test commands those toolchains' own files support. Small on purpose: one install line and one test check each, from a manifest at the folder's top.
import { parseCommandLine } from "@agentx/contracts";
import { findLine } from "../reader.js";
import type { BuildDetection, BuildDetector } from "./types.js";

type Found = Partial<BuildDetection>;
const NO: Found = {};

export const detectRustBuild: BuildDetector = async ({ repo, cwd }) => {
  if (!repo.paths.includes("Cargo.toml")) return NO;
  const text = await repo.read("Cargo.toml") ?? "";
  const at = { path: "Cargo.toml", line: findLine(text, /^\[(?:package|workspace)\]/mu) ?? 1 };
  return { setupCommands: [{ value: parseCommandLine("cargo fetch", cwd, 900), source: at }], checks: [{ value: { id: "unit", label: "Tests (cargo)", kind: "test", command: parseCommandLine("cargo test", cwd, 1_800) }, source: at }] };
};

export const detectRubyBuild: BuildDetector = async ({ repo, cwd }) => {
  if (!repo.paths.includes("Gemfile")) return NO;
  const text = await repo.read("Gemfile") ?? "";
  const found: Found = { setupCommands: [{ value: parseCommandLine("bundle config set --local path vendor/bundle && bundle install", cwd, 900), source: { path: "Gemfile", line: 1 } }], checks: [] };
  const rspec = findLine(text, /^[ \t]*gem[ \t]+["']rspec(?:-rails)?["']/mu);
  if (rspec !== undefined) found.checks!.push({ value: { id: "unit", label: "Tests (rspec)", kind: "test", command: parseCommandLine("bundle exec rspec", cwd, 1_800) }, source: { path: "Gemfile", line: rspec } });
  // Minitest (P4): a Rakefile that defines the `test` task (Rake's or Minitest's TestTask, or a Rails app's own) and a test folder. Not proposed beside rspec: a repository with both names its own check.
  if (rspec === undefined && repo.paths.includes("Rakefile") && repo.paths.some((path) => /^test\/.+\.rb$/u.test(path))) {
    const rakefile = await repo.read("Rakefile") ?? "";
    const task = findLine(rakefile, /\b(?:Rake::TestTask|Minitest::TestTask|Rails\.application\.load_tasks)\b|^[ \t]*task[ \t]*\(?[ \t]*:?["']?test\b/mu);
    if (task !== undefined) found.checks!.push({ value: { id: "unit", label: "Tests (minitest)", kind: "test", command: parseCommandLine("bundle exec rake test", cwd, 1_800) }, source: { path: "Rakefile", line: task } });
  }
  return found;
};

export const detectPhpBuild: BuildDetector = async ({ repo, cwd }) => {
  if (!repo.paths.includes("composer.json")) return NO;
  const text = await repo.read("composer.json") ?? "";
  const found: Found = { setupCommands: [{ value: parseCommandLine("composer install --prefer-source --no-interaction", cwd, 900), source: { path: "composer.json", line: 1 } }], checks: [] };
  let scripts: unknown;
  try { scripts = (JSON.parse(text) as { scripts?: unknown }).scripts; } catch { scripts = undefined; }
  if (scripts !== null && typeof scripts === "object" && !Array.isArray(scripts) && Object.hasOwn(scripts, "test")) {
    found.checks!.push({ value: { id: "unit", label: "Tests (composer)", kind: "test", command: parseCommandLine("composer test", cwd, 1_800) }, source: { path: "composer.json", line: findLine(text, /"test"\s{0,40}:/u) ?? 1 } });
  }
  return found;
};

export const detectDotnetBuild: BuildDetector = async ({ repo, cwd }) => {
  const project = repo.paths.find((path) => !path.includes("/") && /\.(?:sln|slnx|csproj|fsproj)$/u.test(path));
  if (project === undefined) return NO;
  const found: Found = { setupCommands: [{ value: parseCommandLine("dotnet restore", cwd, 900), source: { path: project, line: 1 } }], checks: [] };
  const tests = repo.paths.find((path) => /(?:^|\/)[^/]*Tests?\.(?:cs|fs)proj$/u.test(path));
  if (tests !== undefined) found.checks!.push({ value: { id: "unit", label: "Tests (dotnet)", kind: "test", command: parseCommandLine("dotnet test", cwd, 1_800) }, source: { path: tests, line: 1 } });
  return found;
};

/** A `test:` target in the top Makefile, when no toolchain gave a test check. */
export const detectMakeTest: BuildDetector = async ({ repo, cwd }) => {
  if (!repo.paths.includes("Makefile")) return NO;
  const text = await repo.read("Makefile");
  const line = text === undefined ? undefined : findLine(text, /^test[ \t]*:/mu);
  return line === undefined ? NO : { checks: [{ value: { id: "make-test", label: "Tests (make)", kind: "test", command: parseCommandLine("make test", cwd, 1_800) }, source: { path: "Makefile", line } }] };
};
