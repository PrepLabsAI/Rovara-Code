// The company rule for rows read on the developer routes (decision 45.6, ending): a row says which company it belongs to
// (`companyId`, or `orgId` on a record the hosted product wrote). #1650: a row that says nothing is no company's.
// A row of another company is read as missing, the same as a row that does not exist. A stored company that is not an
// organisation id is refused.
import { IMPLICIT_COMPANY_ID, OrgIdSchema } from "@agentx/contracts";

/** The company a stored row names; `undefined` when it names none; `null` when what it names is not an organisation id. */
export function rowCompany(row: Record<string, unknown>): string | undefined | null {
  const named = row["companyId"] !== undefined ? row["companyId"] : row["orgId"];
  if (named === undefined) return undefined;
  return typeof named === "string" && OrgIdSchema.safeParse(named).success ? named : null;
}

/** Whether `row` names exactly `companyId`. #1650: as recordInCompany (aws/company-check.ts), no company or the built-in placeholder matches nothing. */
export function rowInCompany(row: Record<string, unknown>, companyId: string | undefined): boolean {
  if (companyId === undefined || companyId === IMPLICIT_COMPANY_ID || !OrgIdSchema.safeParse(companyId).success) return false;
  return rowCompany(row) === companyId;
}
