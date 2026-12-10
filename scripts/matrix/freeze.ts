// The freeze-exit bar (PLAN D1, section 3.4): W1 to W10 at three trials each on TWO release candidates; exit when at least 54 of the 60 trials pass, no cell is under 2 of 3 on either candidate, and the platform
// checks had zero failures across both. Pure: it reads the records two runs wrote (matrix-<code>-<cloud>.json) and says pass, fail or not proven. A single run can never exit the freeze.
import { readFileSync } from "node:fs";
import { ENV_VOID_SHARE, FREEZE_RATIO, W_CELL_IDS, W_CELL_TRIALS_MIN, judgedTrials, meetsRatio, wComplete, type CellTally, type GateStatus, type RunRecord } from "./aggregate.js";

export type FreezeReason = "NEEDS_TWO_CANDIDATES" | "PLATFORM_DEFECTS" | "ENV_OVER_10_PERCENT" | "W_INCOMPLETE" | "BELOW_54_OF_60" | "CELL_UNDER_TWO_OF_THREE" | "PARITY_NOT_CHECKED" | "PARITY_NOT_EMPTY";
export interface FreezeVerdict { status: GateStatus; reasons: FreezeReason[]; pooled: { passes: number; trials: number } }
export interface Candidate { pair: { codeSha: string; cloudSha: string }; tallies: readonly CellTally[] }

const wCells = (candidate: Candidate): CellTally[] => candidate.tallies.filter((tally) => W_CELL_IDS.includes(tally.cellId));
/** A cell is under 2 of 3 when its pass rate is below two thirds of its judged trials. */
const underTwoOfThree = (tally: CellTally): boolean => judgedTrials(tally) > 0 && tally.passes * 3 < judgedTrials(tally) * 2;

function envOver(candidate: Candidate): boolean {
  const trials = candidate.tallies.reduce((sum, tally) => sum + tally.trials, 0);
  return trials > 0 && candidate.tallies.reduce((sum, tally) => sum + tally.envs, 0) / trials > ENV_VOID_SHARE;
}

/** Judges the freeze exit over the candidates given. Two different pairs are the least that can say anything; extra candidates are pooled. */
export function freezeExitVerdict(candidates: readonly Candidate[], parity: "empty" | "not_empty" | "not_checked"): FreezeVerdict {
  const distinct = new Set(candidates.map((one) => `${one.pair.codeSha}/${one.pair.cloudSha}`));
  const cells = candidates.flatMap(wCells);
  const pooled = { passes: cells.reduce((sum, tally) => sum + tally.passes, 0), trials: cells.reduce((sum, tally) => sum + judgedTrials(tally), 0) };
  const fail: FreezeReason[] = [];
  const open: FreezeReason[] = [];
  if (candidates.some((one) => one.tallies.some((tally) => tally.platformDefects > 0))) fail.push("PLATFORM_DEFECTS");
  if (cells.some(underTwoOfThree)) fail.push("CELL_UNDER_TWO_OF_THREE");
  if (distinct.size < 2) open.push("NEEDS_TWO_CANDIDATES");
  if (candidates.some(envOver)) open.push("ENV_OVER_10_PERCENT");
  const complete = candidates.length > 0 && candidates.every((one) => wComplete(one.tallies));
  if (!complete) open.push("W_INCOMPLETE");
  if (complete && distinct.size >= 2 && !meetsRatio(pooled.passes, pooled.trials, FREEZE_RATIO)) fail.push("BELOW_54_OF_60");
  if (parity === "not_empty") fail.push("PARITY_NOT_EMPTY");
  if (parity === "not_checked") open.push("PARITY_NOT_CHECKED");
  const status: GateStatus = fail.length > 0 ? "fail" : open.length > 0 ? "not_proven" : "pass";
  return { status, reasons: [...fail, ...open], pooled };
}

/** `npx tsx scripts/matrix/freeze.ts <record.json> <record.json> [--parity empty|not_empty]`: exit 0 only on pass. A person who signs the freeze exit reads this next to the two scoreboards. */
export function freezeMain(argv: readonly string[], read: (path: string) => string = (path) => readFileSync(path, "utf8")): { code: number; text: string } {
  const flag = argv.indexOf("--parity");
  const parityArg = flag < 0 ? undefined : argv[flag + 1];
  if (flag >= 0 && parityArg !== "empty" && parityArg !== "not_empty") return { code: 2, text: "--parity takes empty or not_empty" };
  const parity: "empty" | "not_empty" | "not_checked" = parityArg === "empty" || parityArg === "not_empty" ? parityArg : "not_checked";
  const paths = flag < 0 ? [...argv] : argv.filter((_, index) => index !== flag && index !== flag + 1);
  if (paths.length < 2) return { code: 2, text: "give the two candidates' record files" };
  const candidates = paths.map((path): Candidate => {
    const record = JSON.parse(read(path)) as RunRecord;
    return { pair: record.pair, tallies: record.cells };
  });
  const verdict = freezeExitVerdict(candidates, parity);
  return { code: verdict.status === "pass" ? 0 : 1, text: `freeze exit: ${verdict.status} (${String(verdict.pooled.passes)} of ${String(verdict.pooled.trials)} W trials; each cell needs at least ${String(W_CELL_TRIALS_MIN)} judged)${verdict.reasons.length === 0 ? "" : ` ${verdict.reasons.join(", ")}`}` };
}

if (process.argv[1] !== undefined && /scripts[\\/]matrix[\\/]freeze\.ts$/u.test(process.argv[1])) {
  const outcome = freezeMain(process.argv.slice(2));
  process.stdout.write(`${outcome.text}\n`);
  process.exitCode = outcome.code;
}
