// The company's own partition (`ORG#<company>#...`) is the one place its projects and project grants live. #1650: there is no layout without a company; a missing
// company, or the built-in placeholder one, is refused (requireNamedCompany), never read or written under unscoped keys.
//
//   revisions: `ORG#<c>#PROJECT#<name>` / `REV#<12 digits>`
//   grants:    `ORG#<c>#MEMBER#<person>` / `PROJECT#<name>`
//   reverse:   `ORG#<c>#PROJECT_MEMBERS#<name>` / `DEVELOPER#<person>`
//
// The company always comes from the caller's LIVE membership (or, for a stored record, the company the record itself names), never from a request.
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import {
  IMPLICIT_COMPANY_ID, NOT_IN_A_COMPANY_MESSAGE, OrgIdSchema, agentXError, memberGrantsPk, orgScoped, projectMetaKey, projectPk, projectRevisionKey, type OrgId,
} from "@agentx/contracts";
import { ownPartitionRow } from "./company-check.js";
import { readNamedCompanyRevisionRow } from "./company-revision-row.js";

type Client = { send(command: unknown): Promise<unknown> };
type Key = { pk: string; sk: string };

/** The company whose own partition holds its projects: a valid, NAMED company. Undefined: no company, the built-in company, or an id that does not parse. */
export function namedCompany(companyId: string | undefined): OrgId | undefined {
  if (companyId === undefined || companyId === IMPLICIT_COMPANY_ID) return undefined;
  const parsed = OrgIdSchema.safeParse(companyId);
  return parsed.success ? parsed.data : undefined;
}

/**
 * #1650: what a request that names no company is told. Every project belongs to a company, so a route that finds a project by name alone (the old engine's workspace and
 * pull-request routes, the name-only admin routes; #1662 removes them) or a record stored without a company is refused, never served from the old no-company layout.
 */
export const NO_COMPANY_REFUSED = "This request names no company, so it cannot reach a project: every project belongs to a company now. Use the project from its company.";

/** #1650: a request or record with no company: refused (FORBIDDEN, NO_COMPANY_REFUSED). */
export function noCompanyRefusal(): Error {
  return agentXError("FORBIDDEN", NO_COMPANY_REFUSED);
}

/** #1650: the caller's NAMED company, or a refusal that says there is none. There is no layout without a company to fall back to. */
export function requireNamedCompany(companyId: string | undefined): OrgId {
  const company = namedCompany(companyId);
  if (company === undefined) throw agentXError("FORBIDDEN", NOT_IN_A_COMPANY_MESSAGE);
  return company;
}

/** The partition of a project's revisions for this company. */
export function revisionPkFor(companyId: OrgId, project: string): string {
  return projectPk(requireNamedCompany(companyId), project);
}

/** One revision's key for this company. */
export function revisionKeyFor(companyId: OrgId, project: string, revision: number): Key {
  return projectRevisionKey(requireNamedCompany(companyId), project, revision);
}

/** The partition of a person's project grants for this company. */
export function grantsPkFor(companyId: OrgId, personId: string): string {
  return memberGrantsPk(requireNamedCompany(companyId), personId);
}

/** A person's grant on one project, for this company. */
export function grantKeyFor(companyId: OrgId, personId: string, project: string): Key {
  return { pk: grantsPkFor(companyId, personId), sk: `PROJECT#${project}` };
}

/** The partition listing a project's members (the grant's reverse rows), for this company. */
export function projectMembersPkFor(companyId: OrgId, project: string): string {
  return orgScoped(requireNamedCompany(companyId), `PROJECT_MEMBERS#${project}`);
}

/** One member's reverse row on a project, for this company. */
export function projectMemberRowKeyFor(companyId: OrgId, project: string, personId: string): Key {
  return { pk: projectMembersPkFor(companyId, project), sk: `DEVELOPER#${personId}` };
}

/**
 * A named company's project's latest revision row, in the core's own order (core/task-flow/project-source.ts): the catalog row's pointer, else the newest
 * revision that is not a candidate (a setup waiting for approval). The pointer's row is taken even when it still says `candidate`: an approved setup moves
 * the catalog onto its candidate revision and leaves that flag on the row (core/setup-agent/apply.ts), and the core reads it the same way. A row that does
 * not parse as a project, or that names another company, is absent.
 */
export async function namedCompanyLatestRevisionRow(client: Client, tableName: string, company: OrgId, project: string): Promise<Record<string, unknown> | undefined> {
  const meta = (await client.send(new GetCommand({ TableName: tableName, Key: projectMetaKey(company, project), ConsistentRead: true })) as { Item?: Record<string, unknown> } | undefined)?.Item;
  if (meta?.status === "deleted") return undefined;
  return readNamedCompanyRevisionRow(client, tableName, company, project);
}

/**
 * Whether a named company's project is archived: its META row (`projectMetaKey`) says `archived`, as the core's own project source reads it
 * (core/task-flow/project-source.ts). An archived project stays readable (so it can be restored) but takes no new work. A META row that names
 * another company is drift and counts as archived (fail closed).
 */
export async function namedCompanyProjectArchived(client: Client, tableName: string, company: OrgId, project: string): Promise<boolean> {
  const key = projectMetaKey(company, project);
  const row = (await client.send(new GetCommand({ TableName: tableName, Key: key, ConsistentRead: true })) as { Item?: Record<string, unknown> } | undefined)?.Item;
  return projectMetaArchived(row, company);
}

/** namedCompanyProjectArchived's rule on a META row already read (no row: not archived), so a reader that fetched the row once decides exactly as it does. */
export function projectMetaArchived(row: Record<string, unknown> | undefined, company: OrgId): boolean {
  if (row === undefined) return false;
  return row.status === "archived" || row.status === "deleted" || !ownPartitionRow(row, company);
}

/** The latest revision row of a project for this company (namedCompanyLatestRevisionRow); a missing or built-in company is refused. */
export async function latestRevisionRowFor(client: Client, tableName: string, companyId: OrgId, project: string): Promise<Record<string, unknown> | undefined> {
  return namedCompanyLatestRevisionRow(client, tableName, requireNamedCompany(companyId), project);
}
