// Which company owners' accepts are LIVE (model system slice 4, "an unrated model blocks only with an owner's accept"). A company owner may accept a model that is below the bar for a checking job as a blocker; the accept is
// kept on that job's pin in the company's record (app-model-selection.ts, `ModelPin.accept`). The review gate is pure code over a stored report and cannot read the record, so the broker tells this book what the record says,
// each time it reads it (every save, the sync before a task is read, the moment a review is recorded), and the gate asks the book. The book holds, per company, the accepts as the record holds them NOW:
// an accept that is taken away from the record (a pin removed, changed to another model, accepted under older words) is gone from the book at the next sync, and the gate reads "no accept" at once.
//
// SCOPE: an accept is for one company, one model (by canonical name) and one job. A report carries only a stamp of the accept that was in force when it was recorded (`ReviewAcceptStamp`, written by the broker, never a
// worker); the stamp names the company, so a report can never lean on another company's accept, and it only counts while the book still holds an accept for ITS model and job. Where the book holds nothing for a company
// (not read yet, or the record could not be read) there is no live accept: the model's findings are notes, exactly as without an accept.
import { z } from "zod";
import { canonicalModelName, type ModelIdentifier } from "./models-node.js";

/** The jobs an accept can be for: the three checking jobs. */
export type AcceptJob = "plan_check" | "code_review" | "security_review";

/** An accept as the company's record holds it: who accepted, when, and the version of the words they accepted. */
export interface LiveAccept { by: string; at: string; wordsVersion: number }

/** What the broker writes on a review report it records, when an accept was live for the report's model and job: the company and the accept that was used. Never from a worker. */
export const ReviewAcceptStampSchema = z.object({ org: z.string().min(1).max(100), by: z.string().min(1).max(200), at: z.string().datetime(), v: z.number().int().min(1) }).strict();
export type ReviewAcceptStamp = z.infer<typeof ReviewAcceptStampSchema>;

const companies = new Map<string, Map<string, LiveAccept>>();
/** The most companies the book holds (a process serves a bounded number; past it the oldest read is dropped, which only ever removes an accept). */
const COMPANIES_MAX = 4096;

const keyOf = (model: ModelIdentifier, job: AcceptJob): string => `${job}\u0000${canonicalModelName(model)}`;

/** Replaces what the book holds for the company with the accepts the record holds now (an empty list is "none": every accept of the company is gone). */
export function rememberCompanyAccepts(orgId: string, accepts: ReadonlyArray<{ job: AcceptJob; model: ModelIdentifier; accept: LiveAccept }>): void {
  const next = new Map<string, LiveAccept>();
  for (const entry of accepts) next.set(keyOf(entry.model, entry.job), { ...entry.accept });
  companies.delete(orgId);
  if (next.size === 0) return;
  if (companies.size >= COMPANIES_MAX) { const oldest = companies.keys().next().value; if (oldest !== undefined) companies.delete(oldest); }
  companies.set(orgId, next);
}

/** The live accept of this company for this model and job, or undefined. */
export function liveAcceptFor(orgId: string, model: ModelIdentifier, job: AcceptJob): LiveAccept | undefined {
  return companies.get(orgId)?.get(keyOf(model, job));
}

/** The stamp a broker writes on a review report recorded now: undefined when the company holds no live accept for this model and job. */
export function acceptStampFor(orgId: string, model: ModelIdentifier, job: AcceptJob): ReviewAcceptStamp | undefined {
  const live = liveAcceptFor(orgId, model, job);
  return live === undefined ? undefined : { org: orgId, by: live.by, at: live.at, v: live.wordsVersion };
}

/** TESTS ONLY (it throws outside a test run): empties the book. */
export function clearCompanyAccepts(): void {
  if (typeof process === "undefined" || process.env["VITEST"] === undefined) throw new Error("clearCompanyAccepts is for tests only");
  companies.clear();
}
