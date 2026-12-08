// The name a company shows for a person, for the lines a task and its pull request say of who set a model ("pinned by Priya"). A pin keeps the person as an id in the company's record; the host tells this lookup how to
// turn an id into the name the company shows, and the lines never carry the id. A host with no lookup keeps the id as the record holds it.

/** The name of a person for a company (the hosted name lookup the company already shows), or undefined. */
export type PersonNames = (personId: string) => Promise<string | undefined>;
const lookups = new Map<string, PersonNames>();
const LOOKUPS_MAX = 4096;
/** Said where a person's name cannot be read: never the person's id. */
export const PERSON_UNNAMED = "a company owner";

/** The host tells how to turn a person id into the name the company shows for them. Without a lookup, the id stays as the record holds it. */
export function usePersonNames(orgId: string, lookup: PersonNames | undefined): void {
  if (lookup === undefined) { lookups.delete(orgId); return; }
  if (lookups.size >= LOOKUPS_MAX && !lookups.has(orgId)) lookups.clear();
  lookups.set(orgId, lookup);
}

/** The text a line may carry for a person: their name, one line, at most 80 characters; never their id. */
export async function personNameFor(orgId: string, personId: string): Promise<string> {
  const lookup = lookups.get(orgId);
  if (lookup === undefined) return personId;
  const name = (await lookup(personId).catch(() => undefined))?.replace(/\s+/gu, " ").trim().slice(0, 80);
  return name === undefined || name.length === 0 ? PERSON_UNNAMED : name;
}
