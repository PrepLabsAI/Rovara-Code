import { can, standingOf, type CapabilityId } from "@preplabsai/rovara-code-api";

/**
 * Whether a person may take the action named by a row of the capability table (`@preplabsai/rovara-code-api`, `capabilities.ts`), from the roles the site just read live: the person's company role
 * and, where the row lists project roles, their role in the project asked about (`name` makes a role held on another project give nothing; a site that has no name to hand leaves it out). A role word the table does not know
 * holds nothing, so a missing or odd word is a refusal. The sites ask about a person's own live roles (a key's route allow-list and the sites' own key refusals stay as they are), so no key is passed; the site itself
 * compares the company, reading the live membership of that company. The site keeps its own refusal words and status.
 */
export function roleMay(companyRole: unknown, row: CapabilityId, project?: { name?: string; role: unknown }): boolean {
  return can(standingOf({ companyRole, ...(project === undefined ? {} : { project }), scriptToken: null }), row, project?.name === undefined ? {} : { project: project.name }).allowed;
}

/**
 * `roleMay` for a site that has always let the project grant alone decide when the person has no live company role of the company asked about (a revoked or foreign membership is `undefined`): with no company role
 * the grant counts as a member's, a company role the rows give nothing to. A company role that is present is read as it is, so an owner or admin passes a company row as before.
 */
export function grantMay(companyRole: unknown, row: CapabilityId, project: { name?: string; role: unknown }): boolean {
  return roleMay(companyRole ?? "member", row, project);
}
