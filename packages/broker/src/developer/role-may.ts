import { can, standingOf, type CapabilityId } from "@preplabsai/rovara-code-api";

/**
 * Whether a person may take the action named by a row of the capability table (`@preplabsai/rovara-code-api`, `capabilities.ts`), from the roles the site just read live: the person's company role
 * and, where the row lists project roles, their role in the project asked about. A role word the table does not know holds nothing, so a missing or odd word is a refusal. The sites ask about a person's own live roles (a
 * key's route allow-list and the sites' own key refusals stay as they are), so no key is passed; the site itself compares the company, reading the live membership of that company. The site keeps its own refusal words and status.
 */
export function roleMay(companyRole: unknown, row: CapabilityId, project?: { name: string; role: unknown }): boolean {
  return can(standingOf({ companyRole, ...(project === undefined ? {} : { project }), scriptToken: null }), row, project === undefined ? {} : { project: project.name }).allowed;
}
