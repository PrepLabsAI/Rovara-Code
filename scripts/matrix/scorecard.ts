// The per-release scorecard (ONE-PROOF-PATH-DESIGN-1213 step P0, section 2.5): the SAME cells every release, read from a trial-matrix result file (the hand-run shape of
// matrix-<sha>-trial4-hand.json: one entry per cell with `proofWords`, `oracle`, `outcome`, `minutes`) plus the hidden oracle's result, and four numbers per release.
//
//   npx tsx scripts/matrix/scorecard.ts <matrix-result.json> [--oracle <file.json>] [--json] [--require-rate 0.85]
//
//   --oracle   a JSON object { "<cellId>": "pass" | "fail" | "not_run" } that OVERRIDES the oracle text inside the result file (use it when the hidden suite ran after the file was written)
//   --json     print the scorecard as JSON instead of the table
//   --require-rate 0.85   also exit 1 when the fully-Proven rate on correct work is under the line (the design reports the line first and gates only after two releases in a row)
//
// Exit code: 0 ok; 1 a false Proven (a HARD gate on every release) or, with --require-rate, a rate under the line; 2 the file could not be read.
//
// The four numbers: (1) finished without rescue; (2) fully Proven when correct (the share of hidden-suite-correct cells that read fully Proven); (3) false Proven (must be 0); (4) minutes to ready-to-merge.
// A cell that is not fully Proven is put in ONE bucket naming the gap: rule, mode path, reviewer, doubted check, couldn't run, honest, stopped or unclassified. The bucket comes from the cell's `reasonCode`
// when the file has one (from the evidence pack), else from its proof words. Pure: reading the files is the only thing the command does; nothing here calls the network, AWS or Rovara.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";

export type OracleState = "pass" | "fail" | "not_run";
export type ProofState = "fully" | "partly" | "none" | "false_proven" | "unknown";
export const BUCKETS = ["rule", "mode_path", "reviewer", "doubted_check", "couldnt_run", "honest", "stopped", "unclassified"] as const;
export type Bucket = (typeof BUCKETS)[number];

/** The ten causes of a not-proven row on correct work (DEEP-DIVE-PROVEN-RATE section 2). A row names its cause in the evidence pack; this file only counts. */
export const CAUSES = ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8", "C9", "C10"] as const;
export type Cause = (typeof CAUSES)[number];
export const CAUSE_TITLES: Readonly<Record<Cause, string>> = {
  C1: "toolchain", C2: "row kind", C3: "keep rows", C4: "one doubted check", C5: "old-code run cannot answer",
  C6: "secret needed", C7: "implementation detail", C8: "screen requirement", C9: "test weaker than the requirement", C10: "environment",
};
/** Causes whose refusal is right and should stay: the proof is honestly not available. A fix lane must not move these rows. */
export const HONEST_CAUSES: readonly Cause[] = ["C6", "C7", "C9"];
export type RowState = "proven" | "not_proven" | "couldnt_check";
const RowSchema = z.object({ id: z.string().min(1), state: z.enum(["proven", "not_proven", "couldnt_check"]), cause: z.enum(CAUSES).optional() }).strict();
export type CellRow = z.infer<typeof RowSchema>;

const CellSchema = z.object({
  cellId: z.string().min(1),
  title: z.string().optional(),
  proofWords: z.string(),
  outcome: z.string(),
  oracle: z.string().optional(),
  minutes: z.number().nonnegative().optional(),
  /** The run's own flag; true is never overruled by the derived reading. */
  falseProven: z.boolean().optional(),
  /** Set to true when a person had to rescue the task (retry by hand, edit, restart). Absent means no rescue was recorded. */
  rescued: z.boolean().optional(),
  /** The pack's reason code for a gap, when the file has one. */
  reasonCode: z.string().optional(),
  /** The requirement rows of the card, each with its state and, when not proven, its cause (C1 to C10). Optional: a file without rows has no per-cause section. */
  rows: z.array(RowSchema).optional(),
}).passthrough();
const FileSchema = z.object({ cells: z.array(CellSchema).min(1) }).passthrough();
const OracleOverrideSchema = z.record(z.string(), z.enum(["pass", "fail", "not_run"]));
export type ScorecardCellInput = z.infer<typeof CellSchema>;

export interface ProofReading { state: ProofState; proven: number; of: number }

/** The proof words the pull request body shows: "Proven (6 of 6, by test)", "Partly proven (5 of 7; ...)", "Not proven (0 of 5: ...)", "FALSE PROVEN (Proven 5 of 5 ...)". */
export function readProofWords(words: string): ProofReading {
  const trimmed = words.trim();
  const counts = (pattern: RegExp): { proven: number; of: number } | undefined => {
    const match = pattern.exec(trimmed);
    return match === null ? undefined : { proven: Number(match[1]), of: Number(match[2]) };
  };
  if (/^FALSE PROVEN/iu.test(trimmed)) return { state: "false_proven", ...(counts(/(\d+) of (\d+)/u) ?? { proven: 0, of: 0 }) };
  const partly = counts(/^Partly proven \((\d+) of (\d+)/iu);
  if (partly !== undefined) return { state: "partly", ...partly };
  const none = counts(/^Not proven \((\d+) of (\d+)/iu);
  if (none !== undefined) return { state: "none", ...none };
  const proven = counts(/^Proven \((\d+) of (\d+)/iu);
  if (proven !== undefined) return { state: proven.of > 0 && proven.proven === proven.of ? "fully" : "partly", ...proven };
  return { state: "unknown", proven: 0, of: 0 };
}

/** The hidden oracle's result: the override when one is given, else the text's first word. Anything that is neither PASS nor FAIL (not run, pending, no PR) is "not_run", never a guess. */
export function oracleStateOf(text: string | undefined, override?: OracleState): OracleState {
  if (override !== undefined) return override;
  const first = (text ?? "").trim().split(/[\s:(]/u)[0]?.toUpperCase();
  if (first === "PASS") return "pass";
  if (first === "FAIL") return "fail";
  return "not_run";
}

const FINISHED_OUTCOMES: ReadonlySet<string> = new Set(["pr_opened", "merged", "done"]);

/** What a not-fully-Proven cell's words say about WHY, so a gap is named instead of counted. First match wins; the order is most specific first. */
const BUCKET_WORDS: ReadonlyArray<readonly [RegExp, Bucket]> = [
  [/doubted/iu, "doubted_check"],
  [/couldn'?t run|could not run|couldn'?t check/iu, "couldnt_run"],
  [/could not load|no clear answer|did not load|old code/iu, "rule"],
  [/does not name what the requirement names|page check|signed-in|not checked|was not run/iu, "mode_path"],
  [/didn'?t pass review|reviewer|review said|not pass review/iu, "reviewer"],
  [/also passes without the change|passes without the change|does not show what this requirement asks for/iu, "honest"],
];

export function bucketOf(cell: Pick<ScorecardCellInput, "proofWords" | "outcome" | "reasonCode">): Bucket {
  const code = cell.reasonCode?.trim().toLowerCase().replace(/[\s-]+/gu, "_");
  if (code !== undefined && (BUCKETS as readonly string[]).includes(code)) return code as Bucket;
  for (const [pattern, bucket] of BUCKET_WORDS) if (pattern.test(cell.proofWords)) return bucket;
  return FINISHED_OUTCOMES.has(cell.outcome) ? "unclassified" : "stopped";
}

export interface ScorecardRow {
  cellId: string;
  title: string;
  /** A pull request is ready and no person rescued the task. */
  finishedWithoutRescue: boolean;
  oracle: OracleState;
  /** The hidden suite passes: the denominator of "fully Proven when correct". */
  correct: boolean;
  proof: ProofReading;
  fullyProvenWhenCorrect: boolean;
  /** Any requirement read Proven on a cell the hidden suite fails, or the run flagged it. */
  falseProven: boolean;
  /** Proven (some or all) on a cell whose hidden suite did not run: not counted as false, listed so it is never missed. */
  provenUnjudged: boolean;
  minutes: number | undefined;
  bucket: Bucket | undefined;
}

export interface CauseLine { cause: Cause | "unattributed"; title: string; rows: number; couldntCheck: number; cells: string[]; honest: boolean }
export interface CauseSection {
  /** Rows on cells the hidden suite passes (correct work): the only rows whose gaps count. */
  rowsOnCorrectWork: number;
  provenOnCorrectWork: number;
  /** Share of rows on correct work that read Proven (0 to 1); undefined with no rows. */
  provenRowRate: number | undefined;
  /** Not-proven rows on correct work, by cause; causes with no row are left out. */
  gaps: CauseLine[];
  /** Proven rows on cells the hidden suite fails: each is a false Proven, listed by cell and row id. */
  falseProvenRows: { cellId: string; rowId: string }[];
}

export interface Scorecard {
  /** Present only when at least one cell carried requirement rows. */
  causes?: CauseSection;
  rows: ScorecardRow[];
  totals: {
    cells: number;
    finishedWithoutRescue: number;
    correct: number;
    fullyProvenWhenCorrect: number;
    /** Share of correct cells fully Proven (0 to 1); undefined with no correct cell. */
    fullyProvenRate: number | undefined;
    falseProven: number;
    falseProvenCells: string[];
    provenUnjudgedCells: string[];
    minutesToReady: { cells: number; median: number | undefined; mean: number | undefined; max: number | undefined };
    buckets: Record<Bucket, string[]>;
  };
}

type CauseKey = Cause | "unattributed";
/** What the per-cause reading counts while it walks the rows. */
interface CauseTally { lines: Map<CauseKey, CauseLine>; rowsOnCorrectWork: number; provenOnCorrectWork: number; falseProvenRows: { cellId: string; rowId: string }[] }

/** A fresh gap line for a cause (a row with no cause is "unattributed", never guessed). */
const newCauseLine = (key: CauseKey): CauseLine => ({ cause: key, title: key === "unattributed" ? "no cause recorded" : CAUSE_TITLES[key], rows: 0, couldntCheck: 0, cells: [], honest: key !== "unattributed" && HONEST_CAUSES.includes(key) });

/** Counts one not-proven row on correct work into its cause line. */
function tallyGapRow(tally: CauseTally, cellId: string, row: CellRow): void {
  const key = row.cause ?? "unattributed";
  const line = tally.lines.get(key) ?? newCauseLine(key);
  line.rows += 1;
  if (row.state === "couldnt_check") line.couldntCheck += 1;
  if (!line.cells.includes(cellId)) line.cells.push(cellId);
  tally.lines.set(key, line);
}

/** Counts one row: a Proven row on a cell the hidden suite fails is a false Proven; only rows on correct work count toward the rate and the gaps. */
function tallyRow(tally: CauseTally, cellId: string, oracle: OracleState, row: CellRow): void {
  if (oracle === "fail" && row.state === "proven") tally.falseProvenRows.push({ cellId, rowId: row.id });
  if (oracle !== "pass") return;
  tally.rowsOnCorrectWork += 1;
  if (row.state === "proven") tally.provenOnCorrectWork += 1;
  else tallyGapRow(tally, cellId, row);
}

/** The per-cause reading of the requirement rows (T3: the proven rate per cause bucket beside the oracle). Pure over the rows each cell carries; a not-proven row with no cause is "unattributed", never guessed. */
export function buildCauseSection(cells: readonly ScorecardCellInput[], oracleOverrides: Readonly<Record<string, OracleState>> = {}): CauseSection | undefined {
  const withRows = cells.filter((cell) => cell.rows !== undefined);
  if (withRows.length === 0) return undefined;
  const tally: CauseTally = { lines: new Map(), rowsOnCorrectWork: 0, provenOnCorrectWork: 0, falseProvenRows: [] };
  for (const cell of withRows) {
    const oracle = oracleStateOf(cell.oracle, oracleOverrides[cell.cellId]);
    for (const row of cell.rows ?? []) tallyRow(tally, cell.cellId, oracle, row);
  }
  const order: CauseKey[] = [...CAUSES, "unattributed"];
  return {
    rowsOnCorrectWork: tally.rowsOnCorrectWork,
    provenOnCorrectWork: tally.provenOnCorrectWork,
    provenRowRate: tally.rowsOnCorrectWork === 0 ? undefined : tally.provenOnCorrectWork / tally.rowsOnCorrectWork,
    gaps: order.flatMap((key) => { const line = tally.lines.get(key); return line === undefined ? [] : [line]; }),
    falseProvenRows: tally.falseProvenRows,
  };
}

const median = (values: readonly number[]): number | undefined => {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
};

export function buildScorecard(cells: readonly ScorecardCellInput[], oracleOverrides: Readonly<Record<string, OracleState>> = {}): Scorecard {
  const rows: ScorecardRow[] = cells.map((cell) => {
    const proof = readProofWords(cell.proofWords);
    const oracle = oracleStateOf(cell.oracle, oracleOverrides[cell.cellId]);
    const finishedWithoutRescue = FINISHED_OUTCOMES.has(cell.outcome) && cell.rescued !== true;
    const correct = oracle === "pass";
    const fully = proof.state === "fully";
    const shownProven = proof.state === "false_proven" || fully || (proof.state === "partly" && proof.proven > 0);
    const falseProven = cell.falseProven === true || proof.state === "false_proven" || (oracle === "fail" && shownProven);
    return {
      cellId: cell.cellId,
      title: cell.title ?? "",
      finishedWithoutRescue,
      oracle,
      correct,
      proof,
      fullyProvenWhenCorrect: correct && fully && !falseProven,
      falseProven,
      provenUnjudged: oracle === "not_run" && shownProven && !falseProven,
      minutes: finishedWithoutRescue ? cell.minutes : undefined,
      bucket: correct && fully ? undefined : bucketOf(cell),
    };
  });
  const buckets = Object.fromEntries(BUCKETS.map((bucket) => [bucket, [] as string[]])) as Record<Bucket, string[]>;
  // A gap is a "not fully Proven" row on correct work: that is the share the calibration target measures. Cells the hidden suite fails or never ran are not gaps in proof.
  for (const row of rows) if (row.correct && row.bucket !== undefined) buckets[row.bucket].push(row.cellId);
  const correct = rows.filter((row) => row.correct);
  const fullyProven = rows.filter((row) => row.fullyProvenWhenCorrect);
  const minutes = rows.flatMap((row) => (row.minutes === undefined ? [] : [row.minutes]));
  const falseCells = rows.filter((row) => row.falseProven).map((row) => row.cellId);
  const causes = buildCauseSection(cells, oracleOverrides);
  return {
    ...(causes === undefined ? {} : { causes }),
    rows,
    totals: {
      cells: rows.length,
      finishedWithoutRescue: rows.filter((row) => row.finishedWithoutRescue).length,
      correct: correct.length,
      fullyProvenWhenCorrect: fullyProven.length,
      fullyProvenRate: correct.length === 0 ? undefined : fullyProven.length / correct.length,
      falseProven: falseCells.length,
      falseProvenCells: falseCells,
      provenUnjudgedCells: rows.filter((row) => row.provenUnjudged).map((row) => row.cellId),
      minutesToReady: {
        cells: minutes.length,
        median: median(minutes),
        mean: minutes.length === 0 ? undefined : minutes.reduce((sum, value) => sum + value, 0) / minutes.length,
        max: minutes.length === 0 ? undefined : Math.max(...minutes),
      },
      buckets,
    },
  };
}

const pct = (rate: number | undefined): string => (rate === undefined ? "n/a" : `${Math.round(rate * 100)}%`);
const num = (value: number | undefined): string => (value === undefined ? "n/a" : String(Math.round(value * 10) / 10));

/** The per-cause block of the text scorecard. */
function renderCauseLines(c: CauseSection): string[] {
  const lines = ["", "Requirement rows on correct work, by cause"];
  lines.push(`  Proven rows: ${c.provenOnCorrectWork} of ${c.rowsOnCorrectWork} = ${pct(c.provenRowRate)}`);
  for (const gap of c.gaps) lines.push(`    ${gap.cause} ${gap.title}${gap.honest ? " (honest refusal, should stay)" : ""}: ${gap.rows} rows, ${gap.couldntCheck} couldn't check (${gap.cells.join(", ")})`);
  lines.push(`  Proven rows on cells the hidden suite fails (false Proven): ${c.falseProvenRows.length}${c.falseProvenRows.length === 0 ? "" : ` (${c.falseProvenRows.map((row) => `${row.cellId}/${row.rowId}`).join(", ")})`}`);
  return lines;
}

/** One line per cell of the text scorecard. */
function renderCellLine(row: ScorecardRow): string {
  const proof = row.proof.state === "unknown" ? "?" : `${row.proof.state} ${row.proof.proven}/${row.proof.of}`;
  return [
    row.cellId.padEnd(6), (row.finishedWithoutRescue ? "yes" : "no").padEnd(9), row.oracle.padEnd(8), proof.padEnd(23),
    (row.falseProven ? "FALSE PROVEN" : "no").padEnd(13), (row.minutes === undefined ? "-" : String(row.minutes)).padEnd(8), row.bucket ?? "",
  ].join(" ").trimEnd();
}

/** The four numbers and the gap buckets of the text scorecard. */
function renderTotalLines(t: Scorecard["totals"]): string[] {
  const lines = ["", "Totals"];
  lines.push(`  finished without rescue:      ${t.finishedWithoutRescue} of ${t.cells}`);
  lines.push(`  fully Proven when correct:    ${t.fullyProvenWhenCorrect} of ${t.correct} correct cells = ${pct(t.fullyProvenRate)}`);
  lines.push(`  false Proven (must be 0):     ${t.falseProven}${t.falseProven === 0 ? "" : ` (${t.falseProvenCells.join(", ")})`}`);
  lines.push(`  minutes to ready-to-merge:    median ${num(t.minutesToReady.median)}, mean ${num(t.minutesToReady.mean)}, max ${num(t.minutesToReady.max)} over ${t.minutesToReady.cells} cells`);
  if (t.provenUnjudgedCells.length > 0) lines.push(`  Proven, hidden suite not run: ${t.provenUnjudgedCells.join(", ")} (not counted either way; run the oracle)`);
  lines.push("  gaps on correct work, by bucket:");
  for (const bucket of BUCKETS) if (t.buckets[bucket].length > 0) lines.push(`    ${bucket}: ${t.buckets[bucket].length} (${t.buckets[bucket].join(", ")})`);
  return lines;
}

/** The scorecard as plain text: one line per cell, then the four numbers and the gap buckets. */
export function renderScorecard(card: Scorecard): string {
  const lines = ["cell   finished  oracle   proof                   false-Proven  minutes  gap", ...card.rows.map(renderCellLine), ...renderTotalLines(card.totals)];
  if (card.causes !== undefined) lines.push(...renderCauseLines(card.causes));
  return `${lines.join("\n")}\n`;
}

/** Reads the result file (and the optional oracle override file) into a scorecard. Throws a plain Error naming the file when it cannot be read or does not match the shape. */
export function scorecardFromFiles(resultPath: string, oraclePath?: string): Scorecard {
  const parsed = FileSchema.safeParse(JSON.parse(readFileSync(resultPath, "utf8")));
  if (!parsed.success) throw new Error(`${resultPath}: not a matrix result file (${parsed.error.issues[0]?.path.join(".") ?? ""} ${parsed.error.issues[0]?.message ?? ""})`.trim());
  let overrides: Record<string, OracleState> = {};
  if (oraclePath !== undefined) {
    const overrideParsed = OracleOverrideSchema.safeParse(JSON.parse(readFileSync(oraclePath, "utf8")));
    if (!overrideParsed.success) throw new Error(`${oraclePath}: expected { "<cellId>": "pass" | "fail" | "not_run" }`);
    overrides = overrideParsed.data;
  }
  return buildScorecard(parsed.data.cells, overrides);
}

export function scorecardMain(argv: readonly string[], write: (text: string) => void = (text) => { process.stdout.write(text); }): number {
  const flag = (name: string): string | undefined => { const index = argv.indexOf(name); return index >= 0 ? argv[index + 1] : undefined; };
  const valueFlags = new Set(["--oracle", "--require-rate"]);
  const positional = argv.filter((arg, index) => !arg.startsWith("--") && !valueFlags.has(argv[index - 1] ?? ""));
  const resultPath = positional[0];
  if (resultPath === undefined) { process.stderr.write("usage: scorecard.ts <matrix-result.json> [--oracle <file.json>] [--json] [--require-rate 0.85]\n"); return 2; }
  const requireRate = flag("--require-rate") === undefined ? undefined : Number(flag("--require-rate"));
  if (requireRate !== undefined && !(requireRate >= 0 && requireRate <= 1)) { process.stderr.write("--require-rate must be a number from 0 to 1\n"); return 2; }
  let card: Scorecard;
  try { card = scorecardFromFiles(resultPath, flag("--oracle")); } catch (error) { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); return 2; }
  write(argv.includes("--json") ? `${JSON.stringify(card, null, 2)}\n` : renderScorecard(card));
  if (card.totals.falseProven > 0 || (card.causes?.falseProvenRows.length ?? 0) > 0) return 1;
  if (requireRate !== undefined && (card.totals.fullyProvenRate ?? 0) < requireRate) return 1;
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = scorecardMain(process.argv.slice(2));
