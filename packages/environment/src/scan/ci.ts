// The CI reader (moved from the broker's rovara-code/ci-checks.ts, and the ONLY one): the checks a repository's CI requires, read from its workflow files, so a plan's Checks section never depends on the planner remembering to look. The
// result is a proposal like any other: it joins the planner's proposed checks (`withCiChecks`), is shown to the person in the plan, and runs only after they approve it. Nothing here runs a
// command or believes the repository: the files are parsed as data, only plain single-program commands that verify code are kept (no shell syntax at all), and every folder stays inside the
// repository. Anything that can't be read leaves the plan as it was.
import { WORKFLOW_PROPOSED_CHECKS_MAX, hasControlCharacter, proposedCheckProblem, withoutHiddenCharacters, type CiCheckInput } from "@agentx/contracts";
import { parseSafeYaml } from "../safe-yaml.js";

/**
 * What the reading of a repository's CI definition needs of a host: the entries of a directory and a file's text, read-only, at one commit of the default branch. A host gives this view
 * (GitHub's is the org's read-only reader); nothing here is GitHub's type. The CodeHost port carries file reads (`fileAtRevision`) but no directory listing, so a host without this view
 * leaves a plan's checks as the planner proposed them.
 */
export interface CiDefinitionReader {
  /** The entries of a directory (undefined when the path is not a directory). */
  list(path: string): Promise<{ entries: ReadonlyArray<{ name: string; path: string; type: string }>; truncated: boolean } | undefined>;
  /** A file's text when it is at most `maxBytes` (undefined when the path is not a file). */
  read(path: string, maxBytes: number): Promise<({ tooLarge: true } | { tooLarge?: false; text: string }) | undefined>;
}

/** A check the CI requires: the command, the folder it runs in (inside the repository) and the workflow it comes from. */
export interface CiCheck extends CiCheckInput { source: string }

/** The most CI checks one repository adds to a plan: the most a plan may propose. */
export const CI_CHECKS_MAX = WORKFLOW_PROPOSED_CHECKS_MAX;
export const WORKFLOW_FOLDER = ".github/workflows";
/** At most this many workflow files are read, each at most this many bytes. */
const WORKFLOW_FILES_MAX = 20;
const WORKFLOW_FILE_MAX_BYTES = 64 * 1024;
const LABEL_MAX = 80;

/** Events that make a workflow part of what a change must pass. */
const CHECKING_EVENTS = new Set(["push", "pull_request", "pull_request_target"]);
/** The script and make-target names that verify code. */
const VERIFY_NAME = /^(?:test|tests|lint|typecheck|type-check|types|check|checks|verify|build|ci|e2e|format:check|(?:test|lint|check|typecheck|type-check|build|e2e)[:_-][a-z0-9:_-]+)$/u;
/** Programs whose every plain invocation is a check, with the first argument they need (absent: any). */
const CHECK_PROGRAMS: Readonly<Record<string, RegExp | undefined>> = {
  pytest: undefined, tox: undefined, nox: undefined, mypy: undefined, pyright: undefined, flake8: undefined, pylint: undefined, eslint: undefined, tsc: undefined, vitest: undefined,
  jest: undefined, mocha: undefined, ruff: /^check$/u, go: /^(?:test|vet|build)$/u, cargo: /^(?:test|clippy|check|fmt|build)$/u, rspec: undefined, rubocop: undefined, phpunit: undefined,
  mvn: /^(?:test|verify|check)$/u,
};
/** A flag that makes a tool rewrite files: a check never does. */
const WRITING_FLAGS = new Set(["--fix", "--write"]);
const NODE_RUNNERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const NODE_BIN_RUNNERS = new Set(["npx", "pnpx", "bunx"]);
const SAFE_FOLDER = /^[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/u;
/** Anything that is shell syntax rather than a plain word. */
const SHELL_SYNTAX = /[|;&<>()`$"'\\*?~!{}[\]#]/u;
/** A word of a plain command: letters, digits and the punctuation of paths, flags and `--flag=value`. */
const PLAIN_WORD = /^[A-Za-z0-9._@+:,/=%-]+$/u;

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether the workflow's `on` includes an event that checks a change. */
function checksChanges(on: unknown): boolean {
  if (typeof on === "string") return CHECKING_EVENTS.has(on);
  if (Array.isArray(on)) return on.some((event) => typeof event === "string" && CHECKING_EVENTS.has(event));
  return isRecord(on) && Object.keys(on).some((event) => CHECKING_EVENTS.has(event));
}

/** A folder that stays inside the repository, joined to its path; undefined for anything else (an absolute path, `..`, a variable, a space). */
function folderUnder(base: string, folder: string): string | undefined {
  const trimmed = folder.trim().replace(/\/+$/u, "");
  if (trimmed === "" || trimmed === ".") return base;
  if (!SAFE_FOLDER.test(trimmed) || trimmed.split("/").some((part) => part === "." || part === "..")) return undefined;
  return `${base}/${trimmed.replace(/^\.\//u, "")}`;
}

/** The words of a plain command, or undefined when the text holds any shell syntax. */
function plainWords(command: string): string[] | undefined {
  if (SHELL_SYNTAX.test(command)) return undefined;
  const words = command.trim().split(/\s+/u).filter((word) => word !== "");
  return words.length > 0 && words.every((word) => PLAIN_WORD.test(word)) ? words : undefined;
}

/** Whether the words are a verification command: a test, lint, type-check or build run by a known program. */
function verifies(words: readonly string[]): boolean {
  const [program = "", first = "", second = ""] = words;
  if (words.some((word) => WRITING_FLAGS.has(word))) return false;
  // Formatting is a check only when it reports instead of rewriting.
  if (program === "cargo" && first === "fmt") return words.includes("--check");
  if (NODE_RUNNERS.has(program)) {
    if (first === "test" || first === "t") return true;
    if (first === "run" || first === "run-script") return VERIFY_NAME.test(second);
    // yarn and pnpm run a script by its bare name; npm and bun do not.
    return (program === "yarn" || program === "pnpm") && VERIFY_NAME.test(first);
  }
  if (NODE_BIN_RUNNERS.has(program)) return first !== "" && Object.hasOwn(CHECK_PROGRAMS, first) && verifies(words.slice(1));
  if (program === "make") return VERIFY_NAME.test(first);
  if (program === "python" || program === "python3") return first === "-m" && ["pytest", "mypy", "unittest", "flake8", "pylint"].includes(second);
  if (program === "uv") return first === "run" && Object.hasOwn(CHECK_PROGRAMS, second) && verifies(words.slice(2));
  if (!Object.hasOwn(CHECK_PROGRAMS, program)) return false;
  const needs = CHECK_PROGRAMS[program];
  return needs === undefined || needs.test(first);
}

/** The commands of a `run` text: one per line, a line ended with a backslash joined to the next, and a chain written with `&&` split, a leading `cd <folder>` moving the rest of the chain. */
function commandsOf(run: string, base: string, all = false): Array<{ words: string[]; cwd: string }> {
  const lines = run.replace(/\\\r?\n[ \t]*/gu, " ").split(/\r?\n/u).map((entry) => entry.trim()).filter((entry) => entry !== "" && !entry.startsWith("#"));
  const found: Array<{ words: string[]; cwd: string }> = [];
  for (const line of lines) {
    let cwd: string | undefined = base;
    for (const part of line.split("&&")) {
      const words = plainWords(part);
      // A move to a folder this reader can't place leaves the rest of the line somewhere unknown: nothing after it is a check.
      if (/^(?:cd|pushd|popd)(?:\s|$)/u.test(part.trim())) { cwd = words !== undefined && words[0] === "cd" && words.length === 2 && cwd !== undefined ? folderUnder(cwd, words[1]!) : undefined; continue; }
      if (words !== undefined && cwd !== undefined && (all || verifies(words))) found.push({ words, cwd });
    }
  }
  return found;
}

/** Whether one `&&` part starts like a check (`npm test | tee out`, `FOO=1 pytest "$DIR"`) but holds shell syntax, so `commandsOf` leaves it out. A plain command, or a `cd`, is not one. */
function partDropsCheck(part: string): boolean {
  if (plainWords(part) !== undefined || /^(?:cd|pushd|popd)(?:\s|$)/u.test(part.trim())) return false;
  const words = part.trim().split(/\s+/u);
  while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[0]!)) words.shift();
  return words.length > 0 && verifies(words);
}

/** Whether a `run` text has a line that starts like a check but holds shell syntax: the scan says so instead of dropping it silently. */
function dropsShellCheck(run: string): boolean {
  const lines = run.replace(/\\\r?\n[ \t]*/gu, " ").split(/\r?\n/u).map((entry) => entry.trim()).filter((entry) => entry !== "" && !entry.startsWith("#"));
  return lines.some((line) => line.split("&&").some(partDropsCheck));
}

const oneLine = (value: string): string => Array.from(value, (char) => (hasControlCharacter(char) ? " " : char)).join("").replace(/\s+/gu, " ").trim();

/** What the workflow files say that setup can use: the checks (as before), install commands, tool versions from `setup-*` actions, browser steps, and fixed-word notes. Never text from a skipped step. */
export interface CiReading {
  checks: CiCheck[];
  installs: Array<{ words: string[]; cwd: string; file: string }>;
  versions: Array<{ tool: string; spec: string; file: string; quote: string }>;
  browsers: Array<{ tool: string; file: string; quote: string }>;
  notes: string[];
}

/** Programs that put system packages on a machine: a getting-ready sandbox has no root, so a step that runs one makes the repository "works with limits". */
const SYSTEM_PACKAGE_PROGRAMS = new Set(["sudo", "apt", "apt-get", "brew", "yum", "dnf", "apk"]);
const SETUP_ACTIONS: Readonly<Record<string, { tool: string; input: string }>> = {
  "actions/setup-node": { tool: "node", input: "node-version" }, "actions/setup-python": { tool: "python", input: "python-version" }, "actions/setup-java": { tool: "java", input: "java-version" },
  "actions/setup-go": { tool: "go", input: "go-version" }, "actions/setup-dotnet": { tool: "dotnet", input: "dotnet-version" },
};
const VERSION_SPEC = /^[A-Za-z0-9.^~<>=*+ -]{1,40}$/u;
const BROWSER_ACTIONS = new Set(["browser-actions/setup-chrome", "browser-actions/setup-firefox"]);

/** What a program's arguments must look like for the command to be an install (the closed table). */
const INSTALL_RULES: Readonly<Record<string, (words: readonly string[]) => boolean>> = {
  npm: ([, first = ""]) => first === "ci" || first === "install" || first === "i",
  yarn: ([, first = ""]) => first === "" || first === "install",
  pnpm: ([, first = ""]) => first === "install" || first === "i",
  bun: ([, first = ""]) => first === "install" || first === "i",
  pip: (words) => words[1] === "install" && words.some((word) => word === "-r" || word === "-e" || word === "."),
  pip3: (words) => words[1] === "install" && words.some((word) => word === "-r" || word === "-e" || word === "."),
  python: (words) => words[1] === "-m" && words[2] === "pip" && words[3] === "install" && words.some((word) => word === "-r" || word === "-e" || word === "."),
  python3: (words) => words[1] === "-m" && words[2] === "pip" && words[3] === "install" && words.some((word) => word === "-r" || word === "-e" || word === "."),
  uv: ([, first = ""]) => first === "sync",
  poetry: ([, first = ""]) => first === "install",
  pipenv: ([, first = ""]) => first === "install",
  bundle: ([, first = ""]) => first === "install",
  composer: ([, first = ""]) => first === "install",
  // A tool install (P4, line-rules.ts `stepKindOf`): Bundler at the version a lock file names. Any other `gem install` is not an install the scan proposes.
  gem: (words) => words[1] === "install" && words[2] === "bundler" && words.slice(3).every((word, index, rest) => /^--no-(?:document|ri|rdoc)$/u.test(word) || ((word === "-v" || word === "--version") && /^["']?[~<>=!]{0,2}\d+(?:\.\d+){0,3}["']?$/u.test(rest[index + 1] ?? "")) || /^["']?[~<>=!]{0,2}\d+(?:\.\d+){0,3}["']?$/u.test(word)),
  go: ([, first = "", second = ""]) => first === "mod" && second === "download",
  cargo: ([, first = ""]) => first === "fetch",
  dotnet: ([, first = ""]) => first === "restore",
};
const GLOBAL_FLAGS = new Set(["-g", "--global", "--user", "--prefix"]);

/** Whether a plain command is an install the table names. A global install, and anything the table does not name, is not one. */
export function installs(words: readonly string[]): boolean {
  if (words.some((word) => GLOBAL_FLAGS.has(word))) return false;
  const rule = Object.hasOwn(INSTALL_RULES, words[0] ?? "") ? INSTALL_RULES[words[0]!] : undefined;
  return rule !== undefined && rule(words);
}

/** The browser a plain command downloads, or undefined (`npx playwright install`, `cypress install`, `puppeteer browsers install`). */
export function browserDownload(words: readonly string[]): string | undefined {
  const rest = NODE_BIN_RUNNERS.has(words[0] ?? "") ? words.slice(1) : words[0] === "pnpm" && words[1] === "exec" ? words.slice(2) : words[0] === "python" || words[0] === "python3" ? words.slice(2) : words;
  const [tool = "", first = "", second = ""] = rest;
  if (first === "install" && (tool === "playwright" || tool === "cypress")) return tool;
  return tool === "puppeteer" && first === "browsers" && second === "install" ? "puppeteer" : undefined;
}

/** Programs a step may not start a command with for the scan: they download and run code, need root, or reach a cloud or a cluster. */
const REMOTE_PROGRAMS = new Set(["curl", "wget", "sudo", "docker", "podman", "aws", "gcloud", "az", "kubectl", "helm", "terraform"]);
const DEPLOY_WORDS = /deploy|publish|release/iu;
/**
 * The scan's fixed sentences for a CI step or file Rovara could not read, in plain words. How we work lists them under the Check step (`isUnreadCiNote`), so a CI step is never skipped silently: the first two are about a
 * step in a GitHub workflow (named when its name is safe to show), the last about a CI system Rovara does not read at all.
 */
export const CI_FILE_NOT_READ_SUFFIX = " was not read. Rovara reads GitHub Actions files only for now.";
const stepIn = (file: string, name: string | undefined): string => (name === undefined ? `one step in ${file}` : `the step "${name}" in ${file}`);
const FIXED_SKIP = (file: string, name: string | undefined): string => `${stepIn(file, name)} was not read, because it needs a secret or a workflow variable, downloads code, needs root or a cloud, or deploys.`;
const SHELL_SKIP = (file: string, name: string | undefined): string => `${stepIn(file, name)} was not read, because it's a shell script rather than a single command.`;
/** A step name that is safe to print in a note: short, plain characters, no long token a secret could hide in. Anything else is left out. */
const safeStepName = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const name = oneLine(value);
  return /^[A-Za-z0-9 _.,:()/+-]{1,60}$/u.test(name) && name.split(" ").every((word) => word.length < 20) ? name : undefined;
};
/** The note that says a CI file of another system was not read. */
export const notReadCiFileNote = (file: string): string => `${file}${CI_FILE_NOT_READ_SUFFIX}`;
/** Whether a scan note says a CI step or file was not read (the fixed sentences above; nothing else a scan says has these forms). */
export const isUnreadCiNote = (note: string): boolean => /^(?:one step|the step "[^"]{1,60}") in \S+ was not read, because /u.test(note) || note.endsWith(CI_FILE_NOT_READ_SUFFIX);

/** The first word of each command of a `run` text (a chain split at `&&`, `||`, `;` and `|`, leading `NAME=value` words dropped). */
function programsOf(run: string): string[] {
  return run.split(/\r?\n|&&|\|\||;|\|/u).map((part) => part.trim().split(/\s+/u).find((word) => !/^[A-Za-z_][A-Za-z0-9_]*=/u.test(word)) ?? "").filter((word) => word !== "");
}

/** Whether the scan must skip a step WHOLE: a `${{` or `secrets.` anywhere in it (run, env, with, if), a program that downloads code, needs root, docker or a cloud, or a deploy word in its name or commands. */
function skippedForScan(step: Json): boolean {
  const text = JSON.stringify(step);
  if (text.includes("${{") || text.includes("secrets.")) return true;
  const run = typeof step["run"] === "string" ? step["run"] : "";
  if (programsOf(run).some((program) => REMOTE_PROGRAMS.has(program))) return true;
  return DEPLOY_WORDS.test(typeof step["name"] === "string" ? step["name"] : "") || DEPLOY_WORDS.test(run);
}

/** What the scan says of the commands of one `run` it cannot use: system packages it cannot install, and a check that holds shell syntax (never dropped silently). */
function scanRunNotes(run: string, file: string, name: string | undefined, note: (text: string) => void): void {
  if (programsOf(run).some((program) => SYSTEM_PACKAGE_PROGRAMS.has(program))) note(`CI installs system packages in ${file}: those cannot be installed here, so this repository may work with limits.`);
  if (dropsShellCheck(run)) note(SHELL_SKIP(file, name));
}

/**
 * One step of a job. For the scan (`scan: true`): a step with a secret, a variable, remote code, root, docker, a cloud or a deploy word is skipped whole and said so; the rest is sorted into installs, browser
 * downloads and checks, and `uses` gives versions and browsers. Otherwise (the plan's Checks and the eval check) it is exactly what the broker's own reader always did: only the plain check commands of a `run`.
 */
function readStep(step: Json, input: { file: string; defaults: unknown; repositoryPath: string; scan: boolean }, reading: CiReading, seen: Set<string>): void {
  const note = (text: string): void => { if (!reading.notes.includes(text)) reading.notes.push(text); };
  if (input.scan && skippedForScan(step)) {
    if (step["run"] !== undefined || step["uses"] !== undefined) note(FIXED_SKIP(input.file, safeStepName(step["name"])));
    if (typeof step["run"] === "string" && programsOf(step["run"]).some((program) => SYSTEM_PACKAGE_PROGRAMS.has(program))) note(`CI installs system packages in ${input.file}: those cannot be installed here, so this repository may work with limits.`);
    return;
  }
  if (input.scan && typeof step["uses"] === "string") readUses(step, input.file, reading);
  if (typeof step["run"] !== "string") return;
  const folder = step["working-directory"] ?? input.defaults;
  const base = folder === undefined ? input.repositoryPath : typeof folder === "string" ? folderUnder(input.repositoryPath, folder) : undefined;
  if (base === undefined) return;
  if (input.scan) scanRunNotes(step["run"], input.file, safeStepName(step["name"]), note);
  for (const { words, cwd } of commandsOf(step["run"], base, input.scan)) {
    const key = `${cwd}\n${words.join(" ")}`;
    if (seen.has(key)) continue;
    const browser = input.scan && !installs(words) ? browserDownload(words) : undefined;
    if (input.scan && installs(words)) reading.installs.push({ words, cwd, file: input.file });
    else if (browser !== undefined) reading.browsers.push({ tool: browser, file: input.file, quote: words.join(" ") });
    else if (verifies(words)) addCheck(step, { words, cwd }, input, reading);
    else continue;
    seen.add(key);
  }
}

/** A check the CI requires, unless the rules for a proposed check would refuse it (it would make every check of the plan unreadable). */
function addCheck(step: Json, command: { words: string[]; cwd: string }, input: { file: string; repositoryPath: string }, reading: CiReading): void {
  const [executable = "", ...args] = command.words;
  const name = typeof step["name"] === "string" ? oneLine(withoutHiddenCharacters(step["name"])) : "";
  const label = `CI: ${name === "" ? command.words.join(" ") : name}`.slice(0, LABEL_MAX).trim();
  if (proposedCheckProblem({ label, cwd: command.cwd, executable, args }, [input.repositoryPath]) !== undefined || reading.checks.length >= CI_CHECKS_MAX) return;
  reading.checks.push({ label, cwd: command.cwd, executable, args, source: input.file });
}

/** The workflow files' readable content (checks, installs, versions, browser steps, notes), in workflow-file name order and step order, each once. Only workflows that run on a push or a pull request count. */
export function readWorkflows(files: ReadonlyArray<{ path: string; text: string }>, repositoryPath: string, options: { scan?: boolean } = {}): CiReading {
  const reading: CiReading = { checks: [], installs: [], versions: [], browsers: [], notes: [] };
  const seen = new Set<string>();
  for (const file of [...files].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))) {
    const parsed = parseSafeYaml(file.text);
    if (!parsed.ok) continue;
    const workflow: unknown = parsed.value.toPlain(parsed.value.document.contents);
    // YAML 1.1 readers turn the key `on` into `true`; this parser doesn't, but a workflow written for one is still read.
    if (!isRecord(workflow) || !checksChanges(workflow["on"] ?? workflow["true"]) || !isRecord(workflow["jobs"])) continue;
    for (const job of Object.values(workflow["jobs"])) {
      if (!isRecord(job) || !Array.isArray(job["steps"])) continue;
      const defaults = isRecord(job["defaults"]) && isRecord(job["defaults"]["run"]) ? job["defaults"]["run"]["working-directory"] : undefined;
      for (const step of job["steps"] as unknown[]) if (isRecord(step)) readStep(step, { file: file.path, defaults, repositoryPath, scan: options.scan === true }, reading, seen);
    }
  }
  return reading;
}

/** A `setup-*` action's version input, or a browser action: said without any other `with:` value, `env:` or text of the step. */
function readUses(step: Json, file: string, reading: CiReading): void {
  const uses = (step["uses"] as string).split("@")[0] ?? "";
  const withBlock = isRecord(step["with"]) ? step["with"] : undefined;
  const setup = SETUP_ACTIONS[uses];
  if (setup !== undefined && withBlock !== undefined) {
    const value = withBlock[setup.input];
    const spec = typeof value === "number" ? String(value) : value;
    if (typeof spec === "string" && VERSION_SPEC.test(spec) && !spec.includes("${{")) reading.versions.push({ tool: setup.tool, spec: spec.trim(), file, quote: `${setup.input}: ${spec.trim()}` });
  }
  if (BROWSER_ACTIONS.has(uses)) reading.browsers.push({ tool: uses.endsWith("chrome") ? "chrome" : "firefox", file, quote: `uses: ${uses}` });
}

/** The checks a repository's workflow files require (the plan's Checks section). `repositoryPath` is the repository's folder in the workspace. */
export function ciChecksFromWorkflows(files: ReadonlyArray<{ path: string; text: string }>, repositoryPath: string): CiCheck[] {
  return readWorkflows(files, repositoryPath).checks;
}

/** The workflow files of a repository through a read-only reader, at most `WORKFLOW_FILES_MAX` of `WORKFLOW_FILE_MAX_BYTES`. Empty when there is no such folder or a file is too large. */
export async function workflowFilesOf(reader: CiDefinitionReader): Promise<Array<{ path: string; text: string }>> {
  const listing = await reader.list(WORKFLOW_FOLDER);
  if (listing === undefined) return [];
  const names = listing.entries.filter((entry) => entry.type === "file" && /\.ya?ml$/iu.test(entry.name)).map((entry) => entry.path).sort().slice(0, WORKFLOW_FILES_MAX);
  const files: Array<{ path: string; text: string }> = [];
  for (const path of names) {
    const file = await reader.read(path, WORKFLOW_FILE_MAX_BYTES);
    if (file !== undefined && file.tooLarge !== true) files.push({ path, text: file.text });
  }
  return files;
}

/**
 * The CI checks of a repository, read through a read-only reader of its default branch: the `yml` and `yaml` files of `.github/workflows`. Empty (never an error) when there is no such folder, a file is
 * too large, or GitHub can't answer: a plan is not held up for a check it can't read.
 */
export async function readCiChecks(reader: CiDefinitionReader, repositoryPath: string): Promise<CiCheck[]> {
  try {
    return ciChecksFromWorkflows(await workflowFilesOf(reader), repositoryPath);
  } catch {
    return [];
  }
}
