// What the run writes: a rating per model and job, and one audit record per run. The writers are interfaces; the JSON-file ones below are today's. Slice 1's ratings store (the gateway's
// CATALOG#RATING# items, packages/contracts/src/review-gate-ratings.ts and its follow-up) will take the same records through its own RatingsWriter. A record carries no case text: counts, bands, digests and ids only.
import { mkdir, readFile, rename, writeFile, appendFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Band, Score } from "./bands.js";
import type { GatingJob } from "./cases.js";

export const GATING_RATINGS_SCHEMA = "rovara-gating-ratings/1";

/** The review-gate job names (contracts review-gate.ts GateJob). The plan check has no cases yet, so it carries the code-review result and says so in `derivedFrom`. */
export type RatingJob = GatingJob | "plan_check";

export interface GatingRating {
  /** The name the agent route takes for the model, and its canonical name (contracts canonicalModelName), which is what the ratings list is keyed by. */
  model: string;
  canonical: string;
  version: string;
  job: RatingJob;
  derivedFrom?: "code_review";
  band: Band;
  /** The review gate's two words: only "full" lets a model block. */
  gateRating: "full" | "notes only";
  /** The score beside the band (caught of planted, wrong blocks of correct). */
  score: Score;
  /** False when the cases were not the full 10 and 10 the bars are set for: a trial, not to be ingested as a rating. */
  complete: boolean;
  /** True when the first run was borderline and a second run was made; the lower stands. */
  rerun: boolean;
  runId: string;
  measuredAt: string;
  /** The three things a rating stands for: the model's version, the reviewer request, the cases. */
  requestDigest: string;
  casesDigest: string;
  fingerprint: string;
}

export interface RatingsWriter {
  /** The ratings last written for a model (any job), newest run first. */
  latest(model: string): Promise<readonly GatingRating[]>;
  write(ratings: readonly GatingRating[]): Promise<void>;
}

/** One record per run. Counts and ids, no text. */
export interface RunAuditRecord {
  runId: string;
  startedAt: string;
  endedAt: string;
  trigger: "weekly" | "new-model" | "manual";
  /** Per model: what happened and what it cost, in micro-dollars. */
  models: ReadonlyArray<{ model: string; outcome: "rated" | "skipped_unchanged" | "capped" | "failed"; calls: number; costMicros: number }>;
  totalCostMicros: number;
  caps: { perModelMicros: number; perRunMicros: number; perDayMicros: number };
  requestDigest: string;
  casesDigest: string;
}

export interface AuditWriter {
  append(record: RunAuditRecord): Promise<void>;
  /** The cost of the runs that started on this UTC day (YYYY-MM-DD), for the day's cap. */
  spentOnDay(day: string): Promise<number>;
}

interface RatingsFile { schema: typeof GATING_RATINGS_SCHEMA; ratings: GatingRating[] }

async function readJson<T>(path: string): Promise<T | undefined> {
  try { return JSON.parse(await readFile(path, "utf8")) as T; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

/** Ratings in one JSON file, replaced whole through a temporary file so a stopped run leaves the old file. A newer rating for the same model and job replaces the older. */
export class JsonFileRatingsWriter implements RatingsWriter {
  constructor(private readonly path: string) {}
  private async read(): Promise<GatingRating[]> {
    const file = await readJson<RatingsFile>(this.path);
    if (file === undefined) return [];
    if (file.schema !== GATING_RATINGS_SCHEMA || !Array.isArray(file.ratings)) throw new Error("the ratings file is not a gating ratings file");
    return file.ratings;
  }
  async latest(model: string): Promise<readonly GatingRating[]> { return (await this.read()).filter((rating) => rating.model === model); }
  async write(ratings: readonly GatingRating[]): Promise<void> {
    const kept = (await this.read()).filter((old) => !ratings.some((next) => next.model === old.model && next.job === old.job));
    await mkdir(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.${String(process.pid)}.tmp`;
    await writeFile(temporary, `${JSON.stringify({ schema: GATING_RATINGS_SCHEMA, ratings: [...kept, ...ratings] } satisfies RatingsFile, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, this.path);
  }
}

/** Audit records as JSON lines, appended. */
export class JsonLinesAuditWriter implements AuditWriter {
  constructor(private readonly path: string) {}
  async append(record: RunAuditRecord): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await appendFile(this.path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  }
  async spentOnDay(day: string): Promise<number> {
    let text: string;
    try { text = await readFile(this.path, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0; throw error; }
    return text.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as RunAuditRecord).filter((record) => record.startedAt.slice(0, 10) === day).reduce((sum, record) => sum + record.totalCostMicros, 0);
  }
}
