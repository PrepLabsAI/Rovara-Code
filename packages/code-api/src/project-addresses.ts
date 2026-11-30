// A project's allowed addresses, as a client reads and changes them (NETWORK-B). The websites a task's machine may reach are the install's built-in package sites plus these: the project's own list. Two inputs make
// the one list a person sees: addresses the project's own file names (`project_file`, read only here) and addresses a company owner or admin allowed (`allowed`: from an address a Get ready session asked for, or typed).
// An address is an exact host name, or `*.` and a name (every name under it, never the name itself; at most PROJECT_WILDCARDS_LIMIT of them). Code refuses the kinds that are never allowed (IP numbers, paste sites, tunnels, open storage, AI model hosts, public suffixes, shared cloud names) in the same fixed words for every door.
//
// Readers are tolerant (unknown members pass through); the add and remove requests are strict. This package imports nothing of Code's.
import { z } from "zod";

/** The most addresses a project holds in the record a person changes (the project's own file has its own limit). */
export const PROJECT_ADDRESSES_LIMIT = 100;
/** The most of those that may be a pattern (`*.example.com`, every name under it). */
export const PROJECT_WILDCARDS_LIMIT = 10;

/** The fixed words a client shows. */
export const PROJECT_ADDRESSES_WORDS = {
  stale: "The addresses changed since you opened them. Reload them and try again.",
  onlyAdmins: "Only a company owner or admin, or the project's administrator, may change a project's allowed addresses.",
  full: "This project already has the most allowed addresses. Remove one first.",
  notThere: "That address is not on this project's list.",
  notFromHere: "That address comes from the project's own file; change it there.",
  unreadable: "The project's allowed addresses could not be read right now.",
  projectGone: "The project is not active, so nothing was changed.",
  neverAllowed: "Some addresses are never allowed: paste and file-drop sites, link shorteners, tunnels, open storage, IP numbers, AI model hosts, public suffixes and shared cloud names.",
  notPlain: "An address is plain letters, digits, dots and hyphens (an international name is written in its xn-- form), with at most one leading *. for a pattern.",
  badPattern: "A pattern is *. followed by a name, such as *.example.com. The * stands for the whole first part and nowhere else.",
  publicSuffix: "A public suffix (such as com or co.uk), or a pattern over one, belongs to many different owners.",
  provider: "A cloud provider's shared name space (such as amazonaws.com): anyone with an account can make names there. Allow the exact address you need instead.",
  sharedHost: "A shared storage address (an S3 endpoint or bucket): any bucket of the region answers there. Name it in the project's own file instead.",
  wildcardsFull: "This project already has the most patterns. Remove one first.",
  patternCovers: "Covers every name under this address, but not the address itself.",
  international: "An international name: it may look like another name.",
} as const;

/** Where an address on the list comes from. */
export const PROJECT_ADDRESS_SOURCES = ["allowed", "project_file"] as const;
/** How an allowed address got there: a person Allowed an address a Get ready session asked for, or typed it. */
export const PROJECT_ADDRESS_VIAS = ["ask", "person"] as const;

export const ProjectAddressSchema = z.object({
  host: z.string().min(1).max(253),
  source: z.enum(PROJECT_ADDRESS_SOURCES).catch("allowed"),
  via: z.enum(PROJECT_ADDRESS_VIAS).optional().catch(undefined),
  /** The person who allowed it (Code's id for a person); absent for an address from the project's own file. */
  by: z.string().optional(),
  at: z.string().optional(),
  /** True for `*.name`: every name under it, never the name itself. */
  pattern: z.boolean().optional().catch(undefined),
  /** True when a label is punycode (`xn--`): it may look like another name. */
  international: z.boolean().optional().catch(undefined),
});
export type ProjectAddress = z.infer<typeof ProjectAddressSchema>;

export const ProjectAddressesViewSchema = z.object({
  /** The revision a change is made from; 0 when nothing was ever allowed here. */
  revision: z.number().int().min(0),
  limit: z.number().int().positive(),
  addresses: z.array(ProjectAddressSchema),
  /** True when the allowed record could not be read: only the project file's addresses are listed and a change is refused. */
  unreadable: z.boolean().optional(),
});
export type ProjectAddressesView = z.infer<typeof ProjectAddressesViewSchema>;

const HostText = z.string().trim().min(1).max(253);
export const ProjectAddressChangeRequestSchema = z.object({ host: HostText, expectedRevision: z.number().int().min(0) }).strict();
export type ProjectAddressChangeRequest = z.infer<typeof ProjectAddressChangeRequestSchema>;

export const ProjectAddressChangedSchema = z.object({ host: z.string(), revision: z.number().int().positive(), changed: z.boolean(), pattern: z.boolean().optional().catch(undefined), international: z.boolean().optional().catch(undefined) });
export type ProjectAddressChanged = z.infer<typeof ProjectAddressChangedSchema>;

export const PROJECT_ADDRESSES_EXAMPLE: ProjectAddressesView = {
  revision: 2, limit: PROJECT_ADDRESSES_LIMIT,
  addresses: [
    { host: "packages.example.com", source: "allowed", via: "ask", by: "a".repeat(64), at: "2026-11-30T14:00:00.000Z" },
    { host: "registry.example.org", source: "project_file" },
  ],
};
