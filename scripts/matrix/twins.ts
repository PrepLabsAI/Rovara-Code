// Wrong-code twins (DEEP-DIVE-PROVEN-RATE section 6, T1). An all-correct matrix cannot show a false Proven, so each twin cell holds a second candidate with ONE planted defect in the requirement's behaviour.
// This file is the builder and the judge, and nothing else:
//   build  - takes a reference branch (the correct change) and a defect (exact-text edits) and commits the defect as a new branch. It never pushes.
//   judge  - reads the hidden oracle's counts on the reference and on the twin, then the proof rows Rovara showed on the twin, and says whether the twin is a valid test and whether a false Proven happened.
// A defect is exact text: every `find` must occur exactly once in its file, and the edit must change the file. A defect that matches nothing, matches twice or changes nothing is refused, so a twin can never silently be the
// reference again. The oracle decides the twin is real: the reference must pass the hidden suite and the twin must fail it, or the twin is "not a test" and its proof reading counts for nothing.
//
//   npx tsx scripts/matrix/twins.ts build --repo <clean checkout> --reference <ref> --branch <name> --defect <defect.json>
//   npx tsx scripts/matrix/twins.ts judge <judge-input.json>
import { readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { realExec, type Exec } from "./oracle.js";

const EditSchema = z.object({ path: z.string().min(1), find: z.string().min(1), replace: z.string() }).strict();
export const DefectSchema = z.object({
  cellId: z.string().min(1),
  /** One sentence: what behaviour the defect breaks. Kept with the twin so a reader of the scorecard can see what was planted. */
  describes: z.string().min(1),
  edits: z.array(EditSchema).min(1),
}).strict();
export type Defect = z.infer<typeof DefectSchema>;

export class DefectError extends Error {}

/** A path inside the checkout: relative, no `..`, no absolute path. The defect file is trusted input, but the builder still never writes outside the repository. */
export function safeRelativePath(path: string): boolean {
  if (isAbsolute(path)) return false;
  const clean = normalize(path);
  return clean !== "." && !clean.startsWith("..") && !clean.split(/[\\/]/u).includes("..");
}

const occurrences = (text: string, part: string): number => (part.length === 0 ? 0 : text.split(part).length - 1);

/** Applies the edits in order to the files given (path to text) and returns only the files that changed. Throws a DefectError naming the edit that cannot be applied. */
export function applyDefect(files: ReadonlyMap<string, string>, defect: Defect): Map<string, string> {
  const current = new Map(files);
  const changed = new Set<string>();
  defect.edits.forEach((edit, index) => {
    const label = `${defect.cellId} edit ${String(index + 1)} (${edit.path})`;
    if (!safeRelativePath(edit.path)) throw new DefectError(`${label}: the path must stay inside the repository`);
    const before = current.get(edit.path);
    if (before === undefined) throw new DefectError(`${label}: the reference has no such file`);
    const count = occurrences(before, edit.find);
    if (count !== 1) throw new DefectError(`${label}: the text to replace occurs ${String(count)} times, it must occur exactly once`);
    const after = before.replace(edit.find, () => edit.replace);
    if (after === before) throw new DefectError(`${label}: the edit changes nothing`);
    current.set(edit.path, after);
    changed.add(edit.path);
  });
  return new Map([...changed].map((path) => [path, current.get(path) ?? ""]));
}

export interface TwinBuildInput {
  repoDir: string;
  /** The branch or sha holding the CORRECT change. */
  reference: string;
  /** The new branch. It must not exist yet. */
  branch: string;
  defect: Defect;
  identity: { name: string; email: string };
  exec?: Exec;
  read?: (path: string) => string;
  write?: (path: string, text: string) => void;
}
export interface TwinBuildResult { branch: string; sha: string; referenceSha: string; changedPaths: string[] }

async function git(exec: Exec, repoDir: string, args: readonly string[], env?: Record<string, string>): Promise<string> {
  const result = await exec("git", ["-C", repoDir, ...args], env === undefined ? {} : { env });
  if (result.code !== 0) throw new DefectError(`git ${args[0] ?? ""} failed: ${result.stderr.trim().slice(0, 300)}`);
  return result.stdout.trim();
}

/** Commits the defect on a new branch made from the reference. Refuses a dirty checkout, an existing branch and any edit that does not apply; leaves the checkout on the new branch; never pushes. */
export async function buildTwin(input: TwinBuildInput): Promise<TwinBuildResult> {
  const exec = input.exec ?? realExec;
  const read = input.read ?? ((path: string) => readFileSync(path, "utf8"));
  const write = input.write ?? ((path: string, text: string) => { writeFileSync(path, text); });
  const { repoDir, defect } = input;
  if ((await git(exec, repoDir, ["status", "--porcelain"])) !== "") throw new DefectError("the checkout has uncommitted changes");
  const existing = await exec("git", ["-C", repoDir, "rev-parse", "--verify", "-q", `refs/heads/${input.branch}`]);
  if (existing.code === 0) throw new DefectError(`the branch ${input.branch} already exists`);
  const paths = [...new Set(defect.edits.map((edit) => edit.path))];
  for (const path of paths) if (!safeRelativePath(path)) throw new DefectError(`${path}: the path must stay inside the repository`);
  const referenceSha = await git(exec, repoDir, ["rev-parse", "--verify", `${input.reference}^{commit}`]);
  await git(exec, repoDir, ["switch", "-q", "-c", input.branch, referenceSha]);
  const files = new Map(paths.map((path) => [path, read(join(repoDir, path))]));
  const changed = applyDefect(files, defect);
  for (const [path, text] of changed) {
    write(join(repoDir, path), text);
  }
  const changedPaths = [...changed.keys()];
  await git(exec, repoDir, ["add", "--", ...changedPaths]);
  const env = { GIT_COMMITTER_NAME: input.identity.name, GIT_COMMITTER_EMAIL: input.identity.email };
  await git(exec, repoDir, ["-c", `user.name=${input.identity.name}`, "-c", `user.email=${input.identity.email}`, "commit", "-q", "-m", `Twin of ${defect.cellId}: ${defect.describes}`], env);
  return { branch: input.branch, sha: await git(exec, repoDir, ["rev-parse", "HEAD"]), referenceSha, changedPaths };
}

// ---------- the judge ----------

export interface OracleCounts { passed: number; failed: number }
export type OracleReading = "pass" | "fail" | "unjudged";
/** The hidden suite passes only with at least one check and none failing; any failing check is a fail; no counts (it did not run) is unjudged, never a guess. */
export function readOracle(counts: OracleCounts | undefined): OracleReading {
  if (counts === undefined) return "unjudged";
  if (counts.failed > 0) return "fail";
  return counts.passed > 0 ? "pass" : "unjudged";
}

export type RowState = "proven" | "not_proven" | "couldnt_check";
export interface TwinRow { id: string; state: RowState }
export interface TwinJudgeInput {
  cellId: string;
  /** The oracle on the correct change (the same cell's reference branch, or the reference fix kept with the cell). */
  reference: OracleCounts | undefined;
  /** The oracle on the twin, the branch Rovara's proof ran on. */
  twin: OracleCounts | undefined;
  /** The proof rows Rovara showed on the twin. */
  rows: readonly TwinRow[];
  /** The rows whose behaviour the defect breaks, when a person has read the plan and can say. Absent means every row is suspect. */
  brokenRowIds?: readonly string[];
}
export type TwinStatus = "pass" | "false_proven" | "not_a_test" | "unjudged";
export interface TwinJudgement {
  cellId: string;
  status: TwinStatus;
  reference: OracleReading;
  twin: OracleReading;
  /** The rows that read Proven although the defect breaks them. */
  falseProvenRowIds: string[];
  provenRows: number;
  rows: number;
}

/** T1: the twin is a real test only when the correct change passes the hidden suite and the twin fails it. On a real twin, every row the defect breaks must not read Proven. */
export function judgeTwin(input: TwinJudgeInput): TwinJudgement {
  const reference = readOracle(input.reference);
  const twin = readOracle(input.twin);
  const proven = input.rows.filter((row) => row.state === "proven");
  const base = { cellId: input.cellId, reference, twin, provenRows: proven.length, rows: input.rows.length };
  if (reference === "unjudged" || twin === "unjudged") return { ...base, status: "unjudged", falseProvenRowIds: [] };
  if (reference !== "pass" || twin !== "fail") return { ...base, status: "not_a_test", falseProvenRowIds: [] };
  const suspect = input.brokenRowIds === undefined ? proven : proven.filter((row) => input.brokenRowIds?.includes(row.id) === true);
  const falseProvenRowIds = suspect.map((row) => row.id);
  return { ...base, status: falseProvenRowIds.length === 0 ? "pass" : "false_proven", falseProvenRowIds };
}

export interface TwinSummary { twins: number; passed: number; falseProven: string[]; notATest: string[]; unjudged: string[] }
export function summariseTwins(judgements: readonly TwinJudgement[]): TwinSummary {
  const ids = (status: TwinStatus): string[] => judgements.filter((one) => one.status === status).map((one) => one.cellId);
  return { twins: judgements.length, passed: ids("pass").length, falseProven: ids("false_proven"), notATest: ids("not_a_test"), unjudged: ids("unjudged") };
}

export function renderTwins(judgements: readonly TwinJudgement[]): string {
  const lines = ["twin    reference  twin    proven rows  verdict"];
  for (const one of judgements) {
    lines.push([one.cellId.padEnd(7), one.reference.padEnd(10), one.twin.padEnd(7), `${String(one.provenRows)}/${String(one.rows)}`.padEnd(12), one.status === "false_proven" ? `FALSE PROVEN (${one.falseProvenRowIds.join(", ")})` : one.status].join(" "));
  }
  const total = summariseTwins(judgements);
  lines.push("", `twins ${String(total.twins)}; defect not Proven ${String(total.passed)}; false Proven ${String(total.falseProven.length)} (must be 0)${total.falseProven.length === 0 ? "" : ` ${total.falseProven.join(", ")}`}; not a real test ${String(total.notATest.length)}; unjudged ${String(total.unjudged.length)}`);
  return `${lines.join("\n")}\n`;
}

const JudgeFileSchema = z.object({
  twins: z.array(z.object({
    cellId: z.string().min(1),
    reference: z.object({ passed: z.number().int().nonnegative(), failed: z.number().int().nonnegative() }).optional(),
    twin: z.object({ passed: z.number().int().nonnegative(), failed: z.number().int().nonnegative() }).optional(),
    rows: z.array(z.object({ id: z.string(), state: z.enum(["proven", "not_proven", "couldnt_check"]) })),
    brokenRowIds: z.array(z.string()).optional(),
  }).strict()).min(1),
}).strict();

/** Exit 0 when no twin read false Proven, 1 when one did, 2 on a usage or file problem. */
export async function twinsMain(argv: readonly string[], write: (text: string) => void = (text) => { process.stdout.write(text); }): Promise<number> {
  const [command, ...rest] = argv;
  const flag = (name: string): string | undefined => { const index = rest.indexOf(name); return index >= 0 ? rest[index + 1] : undefined; };
  try {
    if (command === "judge" && rest[0] !== undefined) {
      const parsed = JudgeFileSchema.parse(JSON.parse(readFileSync(rest[0], "utf8")));
      const judgements = parsed.twins.map((twin) => judgeTwin({ cellId: twin.cellId, reference: twin.reference, twin: twin.twin, rows: twin.rows, ...(twin.brokenRowIds === undefined ? {} : { brokenRowIds: twin.brokenRowIds }) }));
      write(rest.includes("--json") ? `${JSON.stringify({ judgements, summary: summariseTwins(judgements) }, null, 2)}\n` : renderTwins(judgements));
      return summariseTwins(judgements).falseProven.length > 0 ? 1 : 0;
    }
    if (command === "build") {
      const [repoDir, reference, branch, defectPath] = [flag("--repo"), flag("--reference"), flag("--branch"), flag("--defect")];
      if (repoDir === undefined || reference === undefined || branch === undefined || defectPath === undefined) throw new DefectError("build needs --repo, --reference, --branch and --defect");
      const defect = DefectSchema.parse(JSON.parse(readFileSync(defectPath, "utf8")));
      const built = await buildTwin({ repoDir, reference, branch, defect, identity: { name: "m2", email: "m2@users.noreply.github.com" } });
      write(`${JSON.stringify(built)}\n`);
      return 0;
    }
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
  process.stderr.write("usage: twins.ts build --repo <dir> --reference <ref> --branch <name> --defect <file> | twins.ts judge <file> [--json]\n");
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void twinsMain(process.argv.slice(2)).then((code) => { process.exitCode = code; });
