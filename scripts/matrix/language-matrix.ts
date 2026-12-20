// The language matrix (DEEP-DIVE-PROVEN-RATE section 6, T2): about three real repositories per language and runner variant, one fixed set of four tasks per repository, and a score per requirement row
// (Proven, Not proven, Couldn't check). Pass: no "Couldn't check" caused by the toolchain, and the per-kind rates rise.
// This file holds the shape only: what a complete matrix is, how it expands into trials, and how the rows are scored. The repositories and the words of each task live in a manifest file the run is given
// (never in this repository), so no task text or repo choice is fixed here and a held-out repository is never copied in.
//
//   npx tsx scripts/matrix/language-matrix.ts plan <manifest.json>             prints the trials, or what is missing
//   npx tsx scripts/matrix/language-matrix.ts score <rows.json> [--json]       scores the rows a run produced
// Exit code: 0 ok; 1 the matrix is incomplete (plan) or a toolchain "Couldn't check" exists (score); 2 the file could not be read.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { CAUSES, type RowState } from "./scorecard.js";

/** The four fixed tasks of one repository (T2). Each says WHAT kind of requirement row it makes, so the per-kind rate can be read. */
export const TASK_KINDS = ["new_function", "refactor_keep", "readme_file_text", "endpoint_404"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
/** The row kind each task is meant to produce: new behaviour, keep rows, file text, or behaviour plus change. */
export const TASK_ROW_KIND: Readonly<Record<TaskKind, string>> = {
  new_function: "behaviour", refactor_keep: "keep", readme_file_text: "file-text", endpoint_404: "keep and change",
};

/** The languages and runner variants a complete matrix covers, and how many repositories each needs. */
export const LANGUAGE_VARIANTS: Readonly<Record<string, readonly string[]>> = {
  node: ["npm"],
  python: ["pip", "uv", "tox"],
  go: ["go test"],
  rust: ["cargo"],
  java: ["maven", "gradle-groovy", "gradle-kotlin"],
  php: ["phpunit", "laravel"],
  ruby: ["minitest", "rspec"],
  dotnet: ["xunit"],
};
export const REPOS_PER_LANGUAGE = 3;

const TaskSchema = z.object({ kind: z.enum(TASK_KINDS), words: z.string().min(1) }).strict();
const RepoSchema = z.object({
  /** The fixture or project key the run uses (never a customer name). */
  key: z.string().min(1),
  language: z.string().min(1),
  variant: z.string().min(1),
  tasks: z.array(TaskSchema),
}).strict();
export const ManifestSchema = z.object({ repos: z.array(RepoSchema).min(1) }).strict();
export type Manifest = z.infer<typeof ManifestSchema>;

export interface Trial { language: string; variant: string; repo: string; task: TaskKind; words: string }
export interface MatrixPlan {
  trials: Trial[];
  /** What is missing, in plain words; empty when the matrix is complete. */
  problems: string[];
}

/** What is wrong with one repository's task set: a task kind missing or given more than once. */
function taskProblems(repo: Manifest["repos"][number]): string[] {
  const problems: string[] = [];
  for (const kind of TASK_KINDS) {
    const count = repo.tasks.filter((task) => task.kind === kind).length;
    if (count === 0) problems.push(`${repo.key}: no ${kind} task`);
    if (count > 1) problems.push(`${repo.key}: ${kind} task given ${String(count)} times`);
  }
  return problems;
}

/** What each language lacks: fewer than three repositories, or a runner variant no repository covers. */
function coverageProblems(perLanguage: ReadonlyMap<string, Manifest["repos"]>): string[] {
  const problems: string[] = [];
  for (const [language, variants] of Object.entries(LANGUAGE_VARIANTS)) {
    const repos = perLanguage.get(language) ?? [];
    if (repos.length < REPOS_PER_LANGUAGE) problems.push(`${language}: ${String(repos.length)} repositories, ${String(REPOS_PER_LANGUAGE)} needed`);
    for (const variant of variants) if (!repos.some((repo) => repo.variant === variant)) problems.push(`${language}: no repository for the ${variant} runner`);
  }
  return problems;
}

/** Expands the manifest into trials and names every gap: an unknown language or variant, a repository with a missing or repeated task, a language with fewer than three repositories or a runner variant no repository covers. */
export function planLanguageMatrix(manifest: Manifest): MatrixPlan {
  const problems: string[] = [];
  const trials: Trial[] = [];
  const perLanguage = new Map<string, Manifest["repos"]>();
  for (const repo of manifest.repos) {
    const variants = LANGUAGE_VARIANTS[repo.language];
    if (variants === undefined) { problems.push(`${repo.key}: unknown language ${repo.language}`); continue; }
    if (!variants.includes(repo.variant)) problems.push(`${repo.key}: unknown ${repo.language} runner variant ${repo.variant}`);
    perLanguage.set(repo.language, [...(perLanguage.get(repo.language) ?? []), repo]);
    problems.push(...taskProblems(repo));
    for (const task of repo.tasks) trials.push({ language: repo.language, variant: repo.variant, repo: repo.key, task: task.kind, words: task.words });
  }
  problems.push(...coverageProblems(perLanguage));
  return { trials, problems };
}

// ---------- scoring ----------

const RowSchema = z.object({
  language: z.string().min(1),
  repo: z.string().min(1),
  task: z.enum(TASK_KINDS),
  rowId: z.string().min(1),
  state: z.enum(["proven", "not_proven", "couldnt_check"]),
  /** The row's cause from the evidence pack. C1 (toolchain) and C10 (environment) on a "Couldn't check" row are what this matrix exists to drive to zero. */
  cause: z.enum(CAUSES).optional(),
}).strict();
export const RowsFileSchema = z.object({ rows: z.array(RowSchema).min(1) }).strict();
export type LanguageRow = z.infer<typeof RowSchema>;

export interface Tally { proven: number; notProven: number; couldntCheck: number; rows: number; provenRate: number | undefined }
export interface LanguageScore {
  perLanguage: Record<string, Tally>;
  perTask: Record<string, Tally>;
  /** Rows that are "Couldn't check" because of the toolchain or the environment (C1, C10). The pass rule: none. */
  toolchainCouldntCheck: LanguageRow[];
  /** "Couldn't check" rows with no cause recorded: the cause is unknown, so they cannot be ruled out as toolchain or environment. The pass rule: none. */
  unattributedCouldntCheck: LanguageRow[];
  pass: boolean;
}

const emptyTally = (): Tally => ({ proven: 0, notProven: 0, couldntCheck: 0, rows: 0, provenRate: undefined });
function add(tally: Tally, state: RowState): void {
  tally.rows += 1;
  if (state === "proven") tally.proven += 1;
  else if (state === "not_proven") tally.notProven += 1;
  else tally.couldntCheck += 1;
  tally.provenRate = tally.proven / tally.rows;
}

export const TOOLCHAIN_CAUSES: readonly string[] = ["C1", "C10"];

export function scoreLanguageRows(rows: readonly LanguageRow[]): LanguageScore {
  const perLanguage: Record<string, Tally> = {};
  const perTask: Record<string, Tally> = {};
  for (const row of rows) {
    add((perLanguage[row.language] ??= emptyTally()), row.state);
    add((perTask[row.task] ??= emptyTally()), row.state);
  }
  const toolchainCouldntCheck = rows.filter((row) => row.state === "couldnt_check" && row.cause !== undefined && TOOLCHAIN_CAUSES.includes(row.cause));
  const unattributedCouldntCheck = rows.filter((row) => row.state === "couldnt_check" && row.cause === undefined);
  return { perLanguage, perTask, toolchainCouldntCheck, unattributedCouldntCheck, pass: toolchainCouldntCheck.length === 0 && unattributedCouldntCheck.length === 0 };
}

const pct = (value: number | undefined): string => (value === undefined ? "n/a" : `${String(Math.round(value * 100))}%`);
export function renderLanguageScore(score: LanguageScore): string {
  const lines = ["language  rows  proven  not proven  couldn't check  proven rate"];
  for (const [language, tally] of Object.entries(score.perLanguage)) lines.push(`${language.padEnd(9)} ${String(tally.rows).padEnd(5)} ${String(tally.proven).padEnd(7)} ${String(tally.notProven).padEnd(11)} ${String(tally.couldntCheck).padEnd(15)} ${pct(tally.provenRate)}`);
  lines.push("", "task kind          rows  proven  not proven  couldn't check  proven rate");
  for (const [task, tally] of Object.entries(score.perTask)) lines.push(`${task.padEnd(18)} ${String(tally.rows).padEnd(5)} ${String(tally.proven).padEnd(7)} ${String(tally.notProven).padEnd(11)} ${String(tally.couldntCheck).padEnd(15)} ${pct(tally.provenRate)}`);
  lines.push("", `Couldn't check caused by the toolchain or environment: ${String(score.toolchainCouldntCheck.length)} (must be 0)${score.toolchainCouldntCheck.length === 0 ? "" : ` ${score.toolchainCouldntCheck.map((row) => `${row.language}/${row.repo}/${row.task}`).join(", ")}`}`);
  lines.push(`Couldn't check with no cause recorded: ${String(score.unattributedCouldntCheck.length)} (must be 0)${score.unattributedCouldntCheck.length === 0 ? "" : ` ${score.unattributedCouldntCheck.map((row) => `${row.language}/${row.repo}/${row.task}`).join(", ")}`}`);
  return `${lines.join("\n")}\n`;
}

/** Runs one command on the parsed file: the exit code is 0 ok, 1 when the matrix is incomplete (plan) or a toolchain "Couldn't check" exists (score). */
function runLanguageMatrix(command: "plan" | "score", data: unknown, json: boolean, write: (text: string) => void): number {
  if (command === "plan") {
    const plan = planLanguageMatrix(ManifestSchema.parse(data));
    write(json ? `${JSON.stringify(plan, null, 2)}\n` : `${String(plan.trials.length)} trials\n${plan.problems.map((problem) => `missing: ${problem}`).join("\n")}${plan.problems.length === 0 ? "" : "\n"}`);
    return plan.problems.length === 0 ? 0 : 1;
  }
  const score = scoreLanguageRows(RowsFileSchema.parse(data).rows);
  write(json ? `${JSON.stringify(score, null, 2)}\n` : renderLanguageScore(score));
  return score.pass ? 0 : 1;
}

export function languageMatrixMain(argv: readonly string[], write: (text: string) => void = (text) => { process.stdout.write(text); }): number {
  const [command, path] = argv;
  if ((command !== "plan" && command !== "score") || path === undefined) { process.stderr.write("usage: language-matrix.ts plan <manifest.json> | score <rows.json> [--json]\n"); return 2; }
  try {
    return runLanguageMatrix(command, JSON.parse(readFileSync(path, "utf8")) as unknown, argv.includes("--json"), write);
  } catch (error) {
    process.stderr.write(`${path}: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = languageMatrixMain(process.argv.slice(2));
