// The company owner's accepts, as the company's record holds them, handed to the review gate's book (contracts `accept-book.ts`). The gate is pure code over a stored report; this is the one place that reads the record
// for it. An accept lives on a job's pin (`ModelPin.accept`): one company, one model, one job, under the words the owner accepted (`ACCEPT_WORDS_VERSION`: an accept given under older words is no accept).
//
// The book is refreshed (a) by every Save of the record, straight from the pins just written, so a revoke in this process is felt at once; (b) before a task is read, at most every few seconds, so another process's
// Save is felt within that; (c) at the moment a review is recorded, always. A record that cannot be read leaves the book as it was (never a made-up accept).
import { ACCEPT_WORDS_VERSION, rememberCompanyAccepts, type AcceptJob, type DocumentStore, type LiveAccept, type ModelIdentifier, type ModelPins, type OrgId } from "@agentx/contracts";
import { readModelSelectionPolicy } from "./policy-store.js";

const ACCEPT_JOBS: readonly AcceptJob[] = ["plan_check", "code_review", "security_review"];
/** How old a read of the record may be before a task read asks again. */
export const ACCEPTS_MAX_AGE_MS = 5_000;

/** The accepts the pins hold now: a checking job's pin that names a model and carries an accept under the current words. */
export function acceptsOfPins(pins: ModelPins): Array<{ job: AcceptJob; model: ModelIdentifier; accept: LiveAccept }> {
  const out: Array<{ job: AcceptJob; model: ModelIdentifier; accept: LiveAccept }> = [];
  for (const job of ACCEPT_JOBS) {
    const pin = pins[job];
    if (pin?.model !== undefined && pin.accept !== undefined && pin.accept.wordsVersion === ACCEPT_WORDS_VERSION) out.push({ job, model: pin.model, accept: { by: pin.accept.by, at: pin.accept.at, wordsVersion: pin.accept.wordsVersion } });
  }
  return out;
}

/** Hands the book the accepts of these pins (a Save). */
export const rememberAcceptsOfPins = (orgId: string, pins: ModelPins): void => rememberCompanyAccepts(orgId, acceptsOfPins(pins));

const lastRead = new Map<string, number>();
const LAST_READ_MAX = 4096;

/** Reads the company's record from the store and hands the book what it holds. `maxAgeMs` 0 always reads. Never throws: a record that cannot be read leaves the book as it was. */
export async function syncCompanyAccepts(store: Pick<DocumentStore, "get">, orgId: OrgId, options: { maxAgeMs?: number; now?: () => number } = {}): Promise<void> {
  const now = (options.now ?? Date.now)();
  const maxAge = options.maxAgeMs ?? 0;
  const seen = lastRead.get(orgId);
  if (maxAge > 0 && seen !== undefined && now >= seen && now - seen < maxAge) return;
  try {
    const policy = await readModelSelectionPolicy(store, orgId);
    rememberAcceptsOfPins(orgId, policy.pins);
    if (lastRead.size >= LAST_READ_MAX) lastRead.clear();
    lastRead.set(orgId, now);
  } catch { /* the record could not be read: the book is as it was */ }
}

/** TESTS ONLY: forgets when each company's record was last read. */
export const forgetAcceptReads = (): void => { lastRead.clear(); };
