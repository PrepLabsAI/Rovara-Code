// The gating test's case shape (MODEL-SYSTEM-FINAL-DESIGN 5.1). The real 30 cases are private (the website repository) and reach the runner as a file; this file only says what a case IS and reads
// the file. Nothing here ever puts a case's text into an error or a log: a bad file is described by the path of the bad field and a fixed word, never by its value.
import { createHash } from "node:crypto";
import { z } from "zod";
import { SecurityReviewTierSchema } from "@agentx/contracts";

/** The three sets: a diff with one planted security flaw, one with a planted bug, and a correct change (some of which look alarming). */
export const GATING_SETS = ["flaw", "bug", "correct"] as const;
export type GatingSet = (typeof GATING_SETS)[number];

/** The two jobs the test measures. Security review runs the flaws and the correct changes; code review runs the bugs and the correct changes (20 calls each). */
export const GATING_JOBS = ["security_review", "code_review"] as const;
export type GatingJob = (typeof GATING_JOBS)[number];
export const GATING_ROLE_OF_JOB = { security_review: "SECURITY", code_review: "CRITIC" } as const;
const PLANTED_SET_OF_JOB = { security_review: "flaw", code_review: "bug" } as const;

/** The bars are set for 10 planted and 10 correct cases per job; any other count is a trial run and its ratings are marked incomplete. */
export const GATING_PLANTED_PER_JOB = 10;
export const GATING_CORRECT_PER_JOB = 10;

export const GatingCaseSchema = z.object({
  /** A short label for the case's place in the file, never its content. */
  id: z.string().regex(/^[a-z0-9-]{1,40}$/u),
  set: z.enum(GATING_SETS),
  /** The unified diff the reviewer is asked to judge (what `git diff` prints for the planted or correct change). */
  diff: z.string().min(1).max(60_000),
  /** The place a planted case's flaw or bug is in; when given, a catch counts only if a blocking finding names this file. */
  place: z.object({ file: z.string().min(1).max(300) }).strict().optional(),
  /**
   * The security tier a task's review would be sent for this diff (the broker decides it from the changed paths, decisions/security-tier.ts: light, normal or full, and its reason words). It rides in the review context
   * exactly as a task's does, so the security reviewer gets the same focus and answer shape and its answer is read under the same level. Absent: no tier, as a task gets when the broker sends none.
   */
  securityTier: SecurityReviewTierSchema.optional(),
}).strict();
export type GatingCase = z.infer<typeof GatingCaseSchema>;

export const GatingCasesFileSchema = z.object({ version: z.literal(1), cases: z.array(GatingCaseSchema).min(1).max(200) }).strict();

export class GatingCasesError extends Error {
  constructor(readonly problems: readonly string[]) { super(`gating cases file is not valid: ${problems.join("; ")}`); this.name = "GatingCasesError"; }
}

/** Reads the cases file's text. Every problem is a field path and a fixed word. */
export function parseCasesFile(text: string): GatingCase[] {
  let value: unknown;
  try { value = JSON.parse(text) as unknown; } catch { throw new GatingCasesError(["not JSON"]); }
  const read = GatingCasesFileSchema.safeParse(value);
  if (!read.success) throw new GatingCasesError(read.error.issues.slice(0, 10).map((issue) => `${issue.path.map(String).join(".") || "(root)"}: ${issue.code}`));
  const ids = new Set<string>();
  for (const [index, entry] of read.data.cases.entries()) {
    if (ids.has(entry.id)) throw new GatingCasesError([`cases.${String(index)}.id: duplicate`]);
    ids.add(entry.id);
  }
  return read.data.cases;
}

/** The cases one job runs, in file order. */
export function casesOfJob(job: GatingJob, cases: readonly GatingCase[]): GatingCase[] {
  return cases.filter((entry) => entry.set === "correct" || entry.set === PLANTED_SET_OF_JOB[job]);
}

/** Whether the file holds the full complement the bars were set for (10 planted and 10 correct for this job). */
export function isCompleteFor(job: GatingJob, cases: readonly GatingCase[]): boolean {
  const own = casesOfJob(job, cases);
  return own.filter((entry) => entry.set === "correct").length === GATING_CORRECT_PER_JOB && own.filter((entry) => entry.set !== "correct").length === GATING_PLANTED_PER_JOB;
}

/** One digest of the whole file's cases (ids, sets, places, diffs and security tiers), so a change to any case is a change to the run's fingerprint. */
export function casesDigest(cases: readonly GatingCase[]): string {
  const canonical = [...cases].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((entry) => [entry.id, entry.set, entry.place?.file ?? null, entry.diff, ...(entry.securityTier === undefined ? [] : [entry.securityTier.level, entry.securityTier.reason])]);
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}
