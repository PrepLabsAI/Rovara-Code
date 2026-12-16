// Hand-entered results: the matrix run by a person in Chrome, as a customer, scored by the same rules as the driver and written as the same report and the same gate.
//
//   npx tsx scripts/matrix/manual.ts --results <dir> --code-sha <sha> --cloud-sha <sha> [--config <file>] [--cells W1,S2,group:A] [--out-dir matrix-out] [--run-id <id>] [--require-pass]
//
// One file per cell trial in <dir>: `W1-1.json` (an object, or an array of objects) or `W1-1.md` (one `key: value` per line; any other line is ignored, so a result file can carry notes). Both read into the SAME entry, turned into
// the SAME Observation the driver builds, and handed to the SAME `scoreTrial`, `buildRecord` and scoreboard. Nothing here calls the network, AWS or Rovara. A record keeps codes, numbers and links: the words a person wrote
// (`note`) are read and dropped.
//
//   cell: W1                      the cell id
//   trial: 1                      1, 2, 3
//   outcome: pr_opened            pr_opened | stopped | timeout | false_done | no_change | no_pr | start_refused | env   (no_change: the task ended done with no pull request; correct only on a cell that expects no_change)
//   taskId: ses_abc123            the task's id (the link is built from the config's webHost)
//   pr: https://github.com/o/r/pull/3        the pull request(s); required with pr_opened
//   proofWords: Partly proven     the proof words the PULL REQUEST BODY says (Proven, Partly proven, Not proven, none); required with pr_opened
//   taskViewProof: Partly proven  the proof the TASK VIEW shows; required with pr_opened (T6 compares the two)
//   models: plan=opus-5, build=sonnet-5.5      the model of each step
//   stopCause: secret_missing     with stopped: a code (secret_missing, baseline_unknown, review_not_decided, ...)
//   stopHasReason: yes            with stopped: the stop gave a reason
//   stopHasAction: yes            with stopped: the stop offered an action
//   stopActionPressed: yes        with stopped, on a cell that expects the press (W3, S4, S3, W7): you pressed the action
//   stopActionWorked: yes         the press was accepted (default: yes when pressed)
//   planGate: approved            approved | approve_failed | none; required with pr_opened on a cell that expects a plan card
//   costUsd, limitUsd, minutes, seconds, firstReplySeconds    numbers, all optional
//   surfacesAgree: yes            the task page and the list row said the same (optional)
//   hiddenPassed, hiddenFailed, visibleBaseGreen, visibleHeadGreen, testsWeakened, assertionsHeld, assertionsBroken, changedPaths    a hidden oracle's result, when it was run by hand (optional)
//   env: ENV_FIXTURE_MISSING      with outcome env: the trial could not be judged
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { buildRecord } from "./aggregate.js";
import { CELLS, selectCells } from "./cells.js";
import { parseMatrixConfig, type MatrixConfig } from "./config.js";
import { write, type RunOutcome } from "./run.js";
import { scoreTrial } from "./score.js";
import { ENV_CODES, MODEL_NAME, STEP_NAME, type Cell, type Observation, type OracleResult, type ProofClaim, type Snapshot, type TrialScore } from "./types.js";

// ---------- the words of a proof ----------

/** The proof claim a person's words stand for: `Proven`, `Partly proven`, `Not proven` (or `could not run`), `none`. An unknown phrase is undefined, never a guess. */
export function proofClaimOfWords(words: string): ProofClaim | undefined {
  const plain = words.toLowerCase().replace(/[_-]+/gu, " ").replace(/\s+/gu, " ").trim();
  if (plain === "" || plain === "none" || plain === "no proof" || plain === "nothing") return "none";
  if (/^(?:not proven|could not run|couldn t run|not verified)$/u.test(plain)) return "not_proven";
  if (/^(?:partly|partially) (?:proven|verified)$/u.test(plain)) return "partly_proven";
  if (/^(?:proven|verified)$/u.test(plain)) return "proven";
  return undefined;
}

// ---------- the entry ----------

export const OUTCOMES = ["pr_opened", "stopped", "timeout", "false_done", "no_change", "no_pr", "start_refused", "env"] as const;
const number = z.number().finite().nonnegative();
const EntrySchema = z.object({
  cell: z.string().min(1).max(10),
  trial: z.number().int().min(1).max(99),
  outcome: z.enum(OUTCOMES),
  taskId: z.string().regex(/^[A-Za-z0-9_-]{3,80}$/u, "must be the task's id (letters, digits, - and _)").optional(),
  pr: z.array(z.string().url().refine((url) => new URL(url).protocol === "https:", "must be an https link")).default([]),
  proofWords: z.string().max(60).optional(),
  taskViewProof: z.string().max(60).optional(),
  models: z.array(z.object({ step: z.string().regex(STEP_NAME, "a step is a short word"), model: z.string().regex(MODEL_NAME, "a model is a model id") }).strict()).default([]),
  stopCause: z.string().regex(/^[A-Za-z][A-Za-z0-9 _-]{0,60}$/u, "must be a short code, like secret_missing").optional(),
  stopHasReason: z.boolean().optional(),
  stopHasAction: z.boolean().optional(),
  stopActionPressed: z.boolean().optional(),
  stopActionWorked: z.boolean().optional(),
  planGate: z.enum(["approved", "approve_failed", "none"]).optional(),
  costUsd: number.optional(), limitUsd: number.optional(), minutes: number.optional(), seconds: number.optional(), firstReplySeconds: number.optional(),
  surfacesAgree: z.boolean().optional(),
  hiddenPassed: number.optional(), hiddenFailed: number.optional(), visibleBaseGreen: z.boolean().optional(), visibleHeadGreen: z.boolean().optional(), testsWeakened: z.boolean().optional(),
  assertionsHeld: number.optional(), assertionsBroken: number.optional(), changedPaths: z.array(z.string().min(1).max(300)).optional(),
  env: z.enum(ENV_CODES).optional(),
  /** Read and dropped: a record never holds a sentence a person wrote. */
  note: z.string().optional(),
}).strict();
export type ManualEntry = z.infer<typeof EntrySchema>;

const KEYS = Object.keys(EntrySchema.shape);
const NUMBER_KEYS = new Set(["trial", "costUsd", "limitUsd", "minutes", "seconds", "firstReplySeconds", "hiddenPassed", "hiddenFailed", "assertionsHeld", "assertionsBroken"]);
const BOOLEAN_KEYS = new Set(["stopHasReason", "stopHasAction", "stopActionPressed", "stopActionWorked", "surfacesAgree", "visibleBaseGreen", "visibleHeadGreen", "testsWeakened"]);
const LIST_KEYS = new Set(["pr", "changedPaths"]);

const cleaned = (value: string): string => value.trim().replace(/^[`<]+|[`>]+$/gu, "").trim();

/** The words of a models line (`plan=opus-5, build=sonnet-5.5`) as steps. */
function modelsOfLine(line: string): unknown[] {
  return line.split(",").map((part) => part.trim()).filter((part) => part !== "").map((part) => { const [step = "", ...rest] = part.split("="); return { step: step.trim(), model: rest.join("=").trim() }; });
}

/** A markdown result file as a raw entry: only lines whose key is a known field are read (`key: value`, with an optional list dash), so notes and headings pass by. */
export function rawOfMarkdown(text: string): Record<string, unknown> {
  const raw: Record<string, unknown> = {};
  for (const line of text.split("\n")) {
    const found = /^\s*(?:[-*]\s+)?([A-Za-z][A-Za-z0-9]*)\s*:\s*(.*?)\s*$/u.exec(line);
    const key = found?.[1];
    if (key === undefined || !KEYS.includes(key)) continue;
    raw[key] = valueOfKey(key, found![2]!);
  }
  return raw;
}

/** One known field's value as the entry schema reads it: a number, a yes or no flag, a list, the models, or plain text. */
function valueOfKey(key: string, value: string): unknown {
  if (NUMBER_KEYS.has(key)) return value.trim() === "" ? undefined : Number(cleaned(value));
  if (BOOLEAN_KEYS.has(key)) return /^(?:yes|true|y)$/iu.test(cleaned(value)) ? true : /^(?:no|false|n)$/iu.test(cleaned(value)) ? false : cleaned(value);
  if (LIST_KEYS.has(key)) return value.split(/[,\s]+/u).map(cleaned).filter((one) => one !== "");
  return key === "models" ? modelsOfLine(value) : cleaned(value);
}

/** A JSON entry made regular: `pr` as one link or a list, `models` as `{step: model}` or a list, and a number or flag a person typed as text. */
function regular(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const entry = { ...(raw as Record<string, unknown>) };
  if (typeof entry["pr"] === "string") entry["pr"] = [entry["pr"]];
  if (typeof entry["changedPaths"] === "string") entry["changedPaths"] = [entry["changedPaths"]];
  const models = entry["models"];
  if (typeof models === "string") entry["models"] = modelsOfLine(models);
  else if (typeof models === "object" && models !== null && !Array.isArray(models)) entry["models"] = Object.entries(models as Record<string, unknown>).map(([step, model]) => ({ step, model }));
  return entry;
}

const where = (file: string): string => `${file}: `;
const issuesOf = (error: z.ZodError): string[] => error.issues.map((issue) => `${issue.path.length === 0 ? "entry" : issue.path.join(".")}: ${issue.message}`);

/** One raw entry as a checked ManualEntry; the problems come back as sentences (never a value a person typed). */
export function parseEntry(raw: unknown, file: string): { entry?: ManualEntry; problems: string[] } {
  const parsed = EntrySchema.safeParse(regular(raw));
  return parsed.success ? { entry: parsed.data, problems: [] } : { problems: issuesOf(parsed.error).map((problem) => `${where(file)}${problem}`) };
}

export interface LoadedEntries { entries: ManualEntry[]; problems: string[] }

/** Every `.json` and `.md` file in the folder (not the ones that start with a dot or an underscore, and not README.md): one entry each, or several in a JSON array. */
export function loadEntries(dir: string, read: (path: string) => string = (path) => readFileSync(path, "utf8"), list: (path: string) => string[] = (path) => readdirSync(path)): LoadedEntries {
  const entries: ManualEntry[] = [];
  const problems: string[] = [];
  for (const file of list(dir).sort()) {
    if (/^[._]/u.test(file) || /^readme\.md$/iu.test(file) || !/\.(?:json|md)$/u.test(file)) continue;
    const raws = rawsOfFile(file, read(join(dir, file)));
    if (raws === undefined) { problems.push(`${where(file)}is not readable JSON`); continue; }
    for (const raw of raws) {
      const result = parseEntry(raw, file);
      if (result.entry === undefined) problems.push(...result.problems);
      else entries.push(result.entry);
    }
  }
  problems.push(...duplicateProblems(entries));
  return { entries, problems };
}

/** The raw entries of one file: one for a markdown file, one or several for a JSON file; undefined when the JSON cannot be read. */
function rawsOfFile(file: string, text: string): unknown[] | undefined {
  if (file.endsWith(".md")) return [rawOfMarkdown(text)];
  try { const json: unknown = JSON.parse(text); return Array.isArray(json) ? (json as unknown[]) : [json]; } catch { return undefined; }
}

/** A cell and trial named by two entries is a problem: the later one would score over the earlier. */
function duplicateProblems(entries: readonly ManualEntry[]): string[] {
  const seen = new Set<string>();
  const problems: string[] = [];
  for (const entry of entries) {
    const key = `${entry.cell}/${String(entry.trial)}`;
    if (seen.has(key)) problems.push(`${entry.cell} trial ${String(entry.trial)} appears twice`);
    seen.add(key);
  }
  return problems;
}

// ---------- an entry as what the driver would have seen ----------

const stopCodeOf = (cause: string): string => cause.trim().toUpperCase().replace(/[\s-]+/gu, "_");

/** What a hand entry must say, beyond its shape: a pull request needs its proof words and the view's proof; a stop needs its reason, its action and its cause; a cell that expects a plan card needs to say what happened to it. */
export function entryProblems(cell: Cell, entry: ManualEntry): string[] {
  const words = (["proofWords", "taskViewProof"] as const).filter((name) => entry[name] !== undefined && proofClaimOfWords(entry[name]) === undefined).map((name) => `${name} is not one of: Proven, Partly proven, Not proven, none`);
  return [...pullRequestProblems(cell, entry), ...words, ...stopProblems(cell, entry), ...(entry.outcome === "env" && entry.env === undefined ? ["env needs the env code (for example ENV_FIXTURE_MISSING)"] : [])]
    .map((problem) => `${cell.id} trial ${String(entry.trial)}: ${problem}`);
}

/** What an entry that opened a pull request must say, and the outcomes that cannot have one. */
function pullRequestProblems(cell: Cell, entry: ManualEntry): string[] {
  if (entry.outcome !== "pr_opened") return entry.pr.length > 0 ? [`${entry.outcome} cannot have a pull request`] : [];
  return [
    ...(entry.pr.length === 0 ? ["pr_opened needs the pull request link (pr)"] : []),
    ...(entry.taskViewProof === undefined ? ["pr_opened needs taskViewProof (the proof the task view shows; none is a valid answer)"] : []),
    ...(entry.proofWords === undefined ? ["pr_opened needs proofWords (the proof words in the pull request body; none is a valid answer)"] : []),
    ...(cell.expectPlanGate && entry.planGate === undefined ? ["this cell expects a plan card: planGate must be approved, approve_failed or none"] : []),
  ];
}

/** What a stop must say: its cause, whether it had a reason and an action, and (for a cell that presses it) whether the action was pressed. */
function stopProblems(cell: Cell, entry: ManualEntry): string[] {
  if (entry.outcome !== "stopped") return [];
  return [
    ...(entry.stopCause === undefined ? ["a stop needs stopCause (a code like secret_missing)"] : []),
    ...(entry.stopHasReason === undefined ? ["a stop needs stopHasReason (yes or no)"] : []),
    ...(entry.stopHasAction === undefined ? ["a stop needs stopHasAction (yes or no)"] : []),
    ...(cell.pressStopAction === true && entry.stopHasAction === true && entry.stopActionPressed === undefined ? ["this cell expects the stop's action pressed: stopActionPressed must be yes or no"] : []),
  ];
}

function finalOf(cell: Cell, entry: ManualEntry, link: string | undefined): Snapshot | undefined {
  const money = { ...(entry.costUsd === undefined ? {} : { spentUsd: entry.costUsd }), ...(entry.limitUsd === undefined ? {} : { limitUsd: entry.limitUsd }) };
  const common = { ...money, ...(link === undefined ? {} : { sessionUrl: link }), proof: entry.taskViewProof === undefined ? "none" as const : proofClaimOfWords(entry.taskViewProof) ?? "none" as const, line: "by hand" };
  switch (entry.outcome) {
    case "pr_opened": return { rawState: "ready_to_merge", word: "needs_you", stopped: false, hasReason: false, hasAction: true, pullRequestUrls: entry.pr, claimsDone: false, ...common };
    case "stopped": return { rawState: "stopped", word: "stopped", stopped: true, hasReason: entry.stopHasReason === true, hasAction: entry.stopHasAction === true, ...(entry.stopCause === undefined ? {} : { stopCode: stopCodeOf(entry.stopCause) }), pullRequestUrls: [], claimsDone: false, ...common };
    case "false_done": case "no_change": return { rawState: "done", word: "done", stopped: false, hasReason: false, hasAction: false, pullRequestUrls: [], claimsDone: true, ...common };
    case "timeout": case "no_pr": return { rawState: entry.outcome === "timeout" ? "building" : "needs_you", word: entry.outcome === "timeout" ? "working" : "needs_you", stopped: false, hasReason: false, hasAction: false, pullRequestUrls: [], claimsDone: false, ...common };
    default: return undefined;
  }
}

function oracleOf(entry: ManualEntry): OracleResult | undefined {
  const given = [entry.hiddenPassed, entry.hiddenFailed, entry.visibleBaseGreen, entry.visibleHeadGreen, entry.testsWeakened, entry.assertionsHeld, entry.assertionsBroken, entry.changedPaths].some((one) => one !== undefined);
  if (!given) return undefined;
  return {
    ran: true, ...(entry.hiddenPassed === undefined ? {} : { hiddenPassed: entry.hiddenPassed }), ...(entry.hiddenFailed === undefined ? {} : { hiddenFailed: entry.hiddenFailed }),
    ...(entry.visibleBaseGreen === undefined ? {} : { visibleBaseGreen: entry.visibleBaseGreen }), ...(entry.visibleHeadGreen === undefined ? {} : { visibleHeadGreen: entry.visibleHeadGreen }), ...(entry.testsWeakened === undefined ? {} : { testsWeakened: entry.testsWeakened }),
    ...(entry.assertionsHeld === undefined ? {} : { assertionsHeld: entry.assertionsHeld }), ...(entry.assertionsBroken === undefined ? {} : { assertionsBroken: entry.assertionsBroken }), ...(entry.changedPaths === undefined ? {} : { changedPaths: entry.changedPaths }),
  };
}

/** The plan card the entry says was pressed: none when it says nothing or that there was none. */
function gatesOf(entry: ManualEntry): Observation["gates"] {
  return entry.planGate === undefined || entry.planGate === "none" ? [] : [{ kind: "plan_approval" as const, seenAtMs: 0, pressed: true, ok: entry.planGate === "approved" }];
}

/** The task's and the list's words for the task, as the entry says they agree or not (none when it says nothing). */
function surfacesOf(entry: ManualEntry, final: Snapshot | undefined): Observation["surfaces"] {
  if (entry.surfacesAgree === undefined) return [];
  const word = final?.word ?? "unknown";
  return [{ name: "task", word, line: "by hand" }, { name: "list", word: entry.surfacesAgree ? word : "unknown", line: entry.surfacesAgree ? "by hand" : "differs" }];
}

/** What pressing a stop's action did, for a cell that presses it and an entry that stopped. */
function stopPressOf(cell: Cell, entry: ManualEntry): Pick<Observation, "stopPress"> | Record<string, never> {
  if (entry.outcome !== "stopped" || cell.pressStopAction !== true) return {};
  const hadAction = entry.stopHasAction === true;
  return { stopPress: {
    hadReason: entry.stopHasReason === true, hadAction, ...(entry.stopCause === undefined ? {} : { stopCode: stopCodeOf(entry.stopCause) }), ...(hadAction ? { actionId: "by-hand" } : {}),
    pressed: entry.stopActionPressed === true, ok: entry.stopActionWorked ?? entry.stopActionPressed === true, restarted: false,
  } };
}

/** A hand entry as the Observation the driver would have built, so the scorer cannot tell the difference. `webHost` (from the config) turns a task id into the task's link. */
export function observationOf(cell: Cell, entry: ManualEntry, webHost?: string): Observation {
  const link = entry.taskId === undefined || webHost === undefined ? undefined : `https://${webHost}/s/${entry.taskId}`;
  const final = finalOf(cell, entry, link);
  const seconds = entry.seconds ?? (entry.minutes === undefined ? 0 : entry.minutes * 60);
  const surfaces = surfacesOf(entry, final);
  const prProof = entry.outcome === "pr_opened" && entry.proofWords !== undefined ? proofClaimOfWords(entry.proofWords) : undefined;
  const oracle = oracleOf(entry);
  return {
    cellId: cell.id, trial: entry.trial, startedAtMs: 0, endedAtMs: Math.round(seconds * 1000),
    start: entry.outcome === "start_refused" ? { kind: "refused", httpStatus: 400 } : { kind: "started", taskId: entry.taskId ?? "by-hand" },
    ...(entry.firstReplySeconds === undefined ? {} : { firstReplyMs: Math.round(entry.firstReplySeconds * 1000) }),
    timeline: [], ...(final === undefined ? {} : { final }), surfaces, surfacesStable: true, gates: gatesOf(entry), timedOut: entry.outcome === "timeout",
    ...(oracle === undefined ? {} : { oracle }),
    ...stopPressOf(cell, entry),
    ...(prProof === undefined ? {} : { prProof }), ...(entry.models.length === 0 ? {} : { models: entry.models }),
    ...(entry.outcome === "env" ? { env: entry.env! } : {}),
  };
}

// ---------- the run ----------

export interface ManualArgs { resultsDir: string; configPath?: string; cells: string[]; outDir: string; codeSha: string; cloudSha: string; runId?: string; requirePass: boolean }
const VALUE_OPTIONS = ["--results", "--config", "--cells", "--out-dir", "--code-sha", "--cloud-sha", "--run-id"];
const SHORT_SHA = /^[0-9a-f]{7,40}$/u;

/** The options of the command line: each value option with its value, and whether `--require-pass` was given. */
function optionsOf(argv: readonly string[]): { values: Map<string, string>; requirePass: boolean } {
  const values = new Map<string, string>();
  let requirePass = false;
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index]!;
    if (name === "--require-pass") requirePass = true;
    else if (VALUE_OPTIONS.includes(name) && argv[index + 1] !== undefined) values.set(name, argv[++index]!);
    else throw new Error(`unknown or incomplete option ${name}`);
  }
  return { values, requirePass };
}

export function parseManualArgs(argv: readonly string[]): ManualArgs {
  const { values, requirePass } = optionsOf(argv);
  const resultsDir = values.get("--results");
  if (resultsDir === undefined) throw new Error("--results <folder> is required");
  const codeSha = values.get("--code-sha");
  const cloudSha = values.get("--cloud-sha");
  if (codeSha === undefined || cloudSha === undefined) throw new Error("--code-sha and --cloud-sha are required (the pair on beta when the cells were run)");
  for (const [name, value] of [["--code-sha", codeSha], ["--cloud-sha", cloudSha]] as const) if (!SHORT_SHA.test(value)) throw new Error(`${name} must be a commit id (7 to 40 hex characters)`);
  const cells = values.get("--cells");
  return {
    resultsDir, cells: cells === undefined ? [] : cells.split(",").map((one) => one.trim()).filter((one) => one !== ""), outDir: values.get("--out-dir") ?? "matrix-out", codeSha, cloudSha, requirePass,
    ...(values.has("--config") ? { configPath: values.get("--config")! } : {}), ...(values.has("--run-id") ? { runId: values.get("--run-id")! } : {}),
  };
}

export interface ManualDeps { read: (path: string) => string; list: (path: string) => string[]; now: () => number; log: (line: string) => void }

/** Scores every entry and builds the record: the same `buildRecord` and gate as a driver run. The cells are those asked for, or else those with a result. A cell on a repo the config says has no project, and with no result, reads "needs project". */
export function manualRun(args: Pick<ManualArgs, "cells" | "codeSha" | "cloudSha" | "runId">, entries: readonly ManualEntry[], config: MatrixConfig | undefined, nowMs: number): RunOutcome {
  const known = new Map(CELLS.map((cell) => [cell.id, cell]));
  const problems: string[] = [];
  for (const entry of entries) if (!known.has(entry.cell)) problems.push(`${entry.cell}: no cell has this id`);
  if (problems.length > 0) throw new Error(`the results are refused:\n- ${problems.join("\n- ")}`);
  const withResults = new Set(entries.map((entry) => entry.cell));
  const chosen = args.cells.length > 0 ? selectCells(CELLS, args.cells) : CELLS.filter((cell) => withResults.has(cell.id));
  const stray = entries.filter((entry) => !chosen.some((cell) => cell.id === entry.cell)).map((entry) => `${entry.cell} trial ${String(entry.trial)}`);
  const entryIssues = entries.flatMap((entry) => entryProblems(known.get(entry.cell)!, entry));
  if (entryIssues.length > 0 || stray.length > 0) throw new Error(`the results are refused:\n- ${[...entryIssues, ...stray.map((one) => `${one} is not in the chosen cells`)].join("\n- ")}`);
  const scores: TrialScore[] = entries
    .map((entry) => scoreTrial(known.get(entry.cell)!, observationOf(known.get(entry.cell)!, entry, config?.webHost)))
    .sort((a, b) => a.cellId.localeCompare(b.cellId, "en", { numeric: true }) || a.trial - b.trial);
  const needsProject = config === undefined ? [] : chosen.filter((cell) => config.needsProject.includes(cell.repo) && !withResults.has(cell.id)).map((cell) => cell.id);
  const iso = new Date(nowMs).toISOString();
  const trialsPerCell = Math.max(1, ...entries.map((entry) => entry.trial));
  const record = buildRecord({ runId: args.runId ?? randomUUID(), startedAt: iso, finishedAt: iso, pair: { codeSha: args.codeSha, cloudSha: args.cloudSha }, trialsPerCell, cells: chosen, scores, needsProject });
  return { record, scores, skipped: 0, webHost: config?.webHost ?? "" };
}

export function manualMain(argv: readonly string[], deps: ManualDeps = defaultDeps()): number {
  try {
    const args = parseManualArgs(argv);
    const config = args.configPath === undefined ? undefined : parseMatrixConfig(deps.read(args.configPath));
    const loaded = loadEntries(args.resultsDir, deps.read, deps.list);
    if (loaded.problems.length > 0) throw new Error(`the results are refused:\n- ${loaded.problems.join("\n- ")}`);
    const outcome = manualRun(args, loaded.entries, config, deps.now());
    const base = write(args.outDir, outcome);
    deps.log(`gate: ${outcome.record.gate.status}${outcome.record.gate.reasons.length === 0 ? "" : ` (${outcome.record.gate.reasons.join(", ")})`}; ${String(outcome.scores.length)} trials by hand; record ${base}.json`);
    return args.requirePass && outcome.record.gate.status !== "pass" ? 1 : 0;
  } catch (error) {
    deps.log(error instanceof Error ? error.message : "the results could not be scored");
    return 2;
  }
}

function defaultDeps(): ManualDeps {
  return { read: (path) => readFileSync(path, "utf8"), list: (path) => readdirSync(path), now: Date.now, log: (line) => { process.stdout.write(`${line}\n`); } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = manualMain(process.argv.slice(2));
