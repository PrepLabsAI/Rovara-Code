// The company owner's accepts, as the company's record holds them, handed to the review gate's book (contracts `accept-book.ts`). The gate is pure code over a stored report; this is the one place that reads the record
// for it. An accept lives on a job's pin (`ModelPin.accept`): one company, one model, one job, under the words the owner accepted (`ACCEPT_WORDS_VERSION`: an accept given under older words is no accept).
//
// The book is refreshed (a) by every Save of the record, straight from the pins just written, so a revoke in this process is felt at once; (b) before a task is read, at most every few seconds, so another process's
// Save is felt within that; (c) at the moment a review or plan check is recorded, always. FAIL CLOSED: a record that cannot be read empties the book for the company (no accept stands on a read that failed), and the next
// read asks again.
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

/** The name of a person for a company (the hosted name lookup the company already shows), or undefined. */
export type PersonNames = (personId: string) => Promise<string | undefined>;
const lookups = new Map<string, PersonNames>();
const LOOKUPS_MAX = 4096;
/** Said where a person's name cannot be read: never the person's id. */
export const ACCEPT_UNNAMED = "a company owner";
/** The host tells the book how to turn a person id into the name the company shows for them (the lines of the pull request and the task then say "accepted by Priya", never an id). A host with no lookup keeps the id as the record holds it. */
export function useAcceptNames(orgId: string, lookup: PersonNames | undefined): void {
  if (lookup === undefined) { lookups.delete(orgId); return; }
  if (lookups.size >= LOOKUPS_MAX && !lookups.has(orgId)) lookups.clear();
  lookups.set(orgId, lookup);
}

/** The text a line may carry for a person: their name, one line, at most 80 characters; never their id. */
export async function personNameFor(orgId: string, personId: string): Promise<string> {
  const lookup = lookups.get(orgId);
  if (lookup === undefined) return personId;
  const name = (await lookup(personId).catch(() => undefined))?.replace(/\s+/gu, " ").trim().slice(0, 80);
  return name === undefined || name.length === 0 ? ACCEPT_UNNAMED : name;
}

const generations = new Map<string, number>();

/** Hands the book the accepts of these pins (a Save, or a read of the record), with each person's name where the host has a lookup. A newer hand-over for the company wins over one still waiting for names. */
export async function rememberAcceptsOfPins(orgId: string, pins: ModelPins): Promise<void> {
  const accepts = acceptsOfPins(pins);
  const generation = (generations.get(orgId) ?? 0) + 1;
  generations.set(orgId, generation);
  if (accepts.length === 0 || !lookups.has(orgId)) { rememberCompanyAccepts(orgId, accepts); return; }
  const named = await Promise.all(accepts.map(async (entry) => ({ ...entry, accept: { ...entry.accept, by: await personNameFor(orgId, entry.accept.by) } })));
  if (generations.get(orgId) === generation) rememberCompanyAccepts(orgId, named);
}

const lastRead = new Map<string, number>();
const LAST_READ_MAX = 4096;

/** Reads the company's record from the store and hands the book what it holds. `maxAgeMs` 0 always reads. Never throws: a record that cannot be read takes every accept of the company out of the book (fail closed). */
export async function syncCompanyAccepts(store: Pick<DocumentStore, "get">, orgId: OrgId, options: { maxAgeMs?: number; now?: () => number } = {}): Promise<void> {
  const now = (options.now ?? Date.now)();
  const maxAge = options.maxAgeMs ?? 0;
  const seen = lastRead.get(orgId);
  if (maxAge > 0 && seen !== undefined && now >= seen && now - seen < maxAge) return;
  try {
    const policy = await readModelSelectionPolicy(store, orgId);
    await rememberAcceptsOfPins(orgId, policy.pins);
    if (lastRead.size >= LAST_READ_MAX) lastRead.clear();
    lastRead.set(orgId, now);
  } catch {
    // The record could not be read: no accept is known to stand, so none does (an unrated checker gives notes only). A hand-over still waiting for names is superseded, and the next read asks again.
    generations.set(orgId, (generations.get(orgId) ?? 0) + 1);
    rememberCompanyAccepts(orgId, []);
    lastRead.delete(orgId);
  }
}

/** TESTS ONLY: forgets when each company's record was last read. */
export const forgetAcceptReads = (): void => { lastRead.clear(); };
