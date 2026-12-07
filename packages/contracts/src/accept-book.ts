// Which company owners' accepts are LIVE (model system slice 4, "an unrated model blocks only with an owner's accept"). A company owner may accept a model that is below the bar for a checking job as a blocker; the accept is
// kept on that job's pin in the company's record (app-model-selection.ts, `ModelPin.accept`). The review gate is pure code over a stored report and cannot read the record, so the broker tells this book what the record says,
// each time it reads it (every save, the sync before a task is read, the moment a review is recorded), and the broker asks the book. The book holds, per company, the accepts as the record holds them NOW:
// an accept that is taken away from the record (a pin removed, changed to another model, accepted under older words) is gone from the book at the next sync.
//
// SCOPE: an accept is for one company, one model (by canonical name) and one job. The broker asks the book, for its own company, at the moment it records a review or a plan check (after reading the record afresh): a
// review recorded under a live accept keeps its blocking meaning (review-gate.ts). Nothing about the accept is written on the report. Where the book holds nothing for a company (not read yet, or the record could not be
// read) there is no live accept: the model's findings are notes, exactly as without an accept.
import { canonicalModelName, type ModelIdentifier } from "./models-node.js";

/** The jobs an accept can be for: the three checking jobs. */
export type AcceptJob = "plan_check" | "code_review" | "security_review";

/** An accept as the company's record holds it: who accepted, when, and the version of the words they accepted. */
export interface LiveAccept { by: string; at: string; wordsVersion: number }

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

/** TESTS ONLY (it throws outside a test run): empties the book. */
export function clearCompanyAccepts(): void {
  if (typeof process === "undefined" || process.env["VITEST"] === undefined) throw new Error("clearCompanyAccepts is for tests only");
  companies.clear();
}
