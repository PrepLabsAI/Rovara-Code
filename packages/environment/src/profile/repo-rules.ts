// ONE-PLAN 1210, M6b (PLAN.md section 6.2 "Read", Appendix B.2 step 1): the repository's OWN instructions as a profile source. Today only Q&A reads them (`answers/overview.ts`); the profile reads them too, to record which
// rule files a repository has, and the plain commands they say to run, so a test or start command can come from "the repo's own words" (source `repo_rules`).
//
// Read-only and bounded: only the paths the reader was given, at most 12 files and 64 KiB each. Nothing is written back to the repository (the owner rule: Rovara reads repo rules and never writes them). A command is
// taken only when it is one plain line that matches a closed table of programs; free text from a rule file is never copied into a command, and never reaches a model from here.
import { readInOrder, type RepositoryReader } from "../reader.js";

export const RULE_FILES_MAX = 12;
export const RULE_FILE_BYTES_MAX = 64 * 1024;
const RULE_PATHS: readonly RegExp[] = [
  /^AGENTS\.md$/u, /^CLAUDE\.md$/u, /^GEMINI\.md$/u, /^CONTRIBUTING(?:\.md)?$/u, /^\.cursorrules$/u, /^\.cursor\/rules\/[^/]+\.mdc?$/u, /^\.github\/copilot-instructions\.md$/u,
  /^\.github\/instructions\/[^/]+\.md$/u, /^\.windsurfrules$/u, /^\.clinerules$/u, /^\.rovara\/rules\/[^/]+\.md$/u, /^docs\/(?:development|contributing)\.md$/iu,
];

/** The rule files a repository has, in a stable order (the root files first). Names only; nothing is read. */
export function ruleFilesOf(paths: readonly string[]): string[] {
  return paths.filter((path) => RULE_PATHS.some((pattern) => pattern.test(path))).sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b)).slice(0, RULE_FILES_MAX);
}

export type RuleCommandKind = "install" | "build" | "test" | "start";
export type RuleCommand = { kind: RuleCommandKind; command: string; file: string; line: number };

/** What a rule file may tell Rovara to run: one plain command of a known program, and nothing with a pipe, a substitution, a redirect, `sudo` or a remote script. */
const PLAIN_COMMAND = /^(?:npm (?:ci|install|test|run [\w:-]+|start)|pnpm (?:install|i|test|run [\w:-]+|dev|start)|yarn(?: (?:install|test|dev|start|[\w:-]+))?|bun (?:install|test|run [\w:-]+)|npx [\w@/.-]+(?: [\w:./=@-]+){0,4}|pytest(?: [\w:./=@-]+){0,4}|python -m pytest(?: [\w:./=@-]+){0,4}|uv (?:sync|run [\w:./=@ -]{1,60})|pip install -r [\w./-]+|poetry (?:install|run [\w:./=@ -]{1,60})|go (?:test|build|run) [\w./.-]+(?: [\w./=-]+){0,3}|cargo (?:test|build|run)(?: [\w./=-]+){0,3}|make [\w-]+|\.?\/?gradlew? [\w:-]+(?: --[\w-]+){0,3}|\.?\/?mvnw? [\w:-]+(?: -[\w-]+){0,3}|bundle (?:install|exec rspec|exec rake)|rake [\w:-]+|composer (?:install|test)|dotnet (?:build|test|run))$/u;
const HEADINGS: ReadonlyArray<{ kind: RuleCommandKind; words: RegExp }> = [
  { kind: "test", words: /\b(?:test|tests|testing|check|checks|ci)\b/iu }, { kind: "start", words: /\b(?:run|running|start|dev|develop|development|serve|server|launch)\b/iu },
  { kind: "build", words: /\bbuild(?:ing)?\b/iu }, { kind: "install", words: /\b(?:install|installation|setup|set up|getting started|prerequisites)\b/iu },
];
const kindOfLine = (command: string, heading: RuleCommandKind | undefined): RuleCommandKind | undefined => {
  if (/\btest\b|pytest|rspec/u.test(command)) return "test";
  if (/\b(?:ci|install|i|sync)\b/u.test(command) && !/ run /u.test(command)) return "install";
  if (/\bbuild\b/u.test(command)) return "build";
  if (/\b(?:dev|start|serve|runserver|bootRun|run)\b/u.test(command)) return "start";
  return heading;
};
const headingKind = (line: string): RuleCommandKind | undefined => (/^#{1,4}\s/u.test(line) ? HEADINGS.find((entry) => entry.words.test(line))?.kind : undefined);
/** A fenced-block line or an inline `code` span, without a prompt. */
const commandsOfLine = (line: string, inFence: boolean): string[] => {
  const trimmed = line.replace(/^\s*[$>]\s+/u, "").trim();
  if (inFence) return [trimmed];
  return [...line.matchAll(/`([^`\n]{2,120})`/gu)].map((match) => (match[1] ?? "").replace(/^[$>]\s+/u, "").trim());
};

const isPlainCommand = (command: string): boolean => command.length <= 200 && PLAIN_COMMAND.test(command) && !/[|;&<>`$(){}\\]/u.test(command);

/** The plain commands one rule file names, each with the line it is on. At most 12. */
export function commandsOfRuleText(text: string, file: string): RuleCommand[] {
  const found: RuleCommand[] = [];
  let heading: RuleCommandKind | undefined;
  let inFence = false;
  const lines = text.slice(0, RULE_FILE_BYTES_MAX).split("\n");
  for (const [index, line] of lines.entries()) {
    if (/^\s*```/u.test(line)) { inFence = !inFence; continue; }
    heading = headingKind(line) ?? heading;
    for (const command of commandsOfLine(line, inFence)) {
      if (!isPlainCommand(command)) continue;
      const kind = kindOfLine(command, heading);
      if (kind !== undefined && !found.some((entry) => entry.command === command)) found.push({ kind, command, file, line: index + 1 });
    }
    if (found.length >= 12) break;
  }
  return found;
}

export type RepoRules = { files: string[]; commands: RuleCommand[]; truncated: boolean };

/** The repository's own rule files and the plain commands they name. Files that cannot be read are listed and give no commands. Never throws. */
export async function readRepoRules(reader: RepositoryReader): Promise<RepoRules> {
  const files = ruleFilesOf(reader.paths);
  const commands: RuleCommand[] = [];
  // The host reads overlap (bounded); the files are taken in the same order, so the commands and the byte budget come out as a one-by-one read gives them.
  const texts = await readInOrder(reader, files).catch(() => [] as Array<string | undefined>);
  for (const [index, file] of files.entries()) {
    try {
      const text = texts[index];
      if (text !== undefined) commands.push(...commandsOfRuleText(text, file));
    } catch { /* a file that cannot be read gives no commands */ }
  }
  return { files, commands, truncated: reader.truncated === true || reader.budgetExhausted?.() === true };
}
