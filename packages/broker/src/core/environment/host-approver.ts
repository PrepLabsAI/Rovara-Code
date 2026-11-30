// NETWORK-B: who may change a project's allowed addresses (Allow or refuse an address a Get ready run asked for, add one, remove one). A company owner or admin, or the project's own administrator on THIS
// project (the standing carries the grant of the project asked about). It is the capability row `project.addresses.change`, its own row so the website-approval row (`project.setup.website`, owner or admin
// only) is not widened. Read live at every use; anything it does not know is a no. (Moved out of the deleted setup-risk.ts by SETUP-AGENT-REMOVAL; the rule is unchanged.)
import { can, standingOf } from "@preplabsai/rovara-code-api";

/** A person's live standing in a company on one project: their company role and their grant on the project. */
export interface SetupApproverStanding { companyRole: "owner" | "admin" | "member"; projectGrant?: "administrator" | "developer" | undefined }

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function addressesChangeAllows(standing: SetupApproverStanding | undefined): boolean {
  if (!isRecord(standing)) return false;
  return can(standingOf({ companyRole: standing.companyRole, project: standing.projectGrant === undefined ? undefined : { role: standing.projectGrant }, scriptToken: null }), "project.addresses.change").allowed;
}
