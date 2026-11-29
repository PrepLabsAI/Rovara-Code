import { can, standingOf, type CapabilityId, type StandingTaskRelation } from "@preplabsai/rovara-code-api";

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

/**
 * `roleMay` for a row that also names a person's relation to ONE task (`task.money.view`: the task's requester; `task.readers`: its owner). The relation comes only from Code's own live reads (the stored starter, the
 * People list, the read rule), never from a request. A missing or unparseable company role holds nothing, relation or not. `relation` left out asks about the company role alone.
 */
export function taskMay(companyRole: unknown, row: CapabilityId, relation: StandingTaskRelation | undefined): boolean {
  return can(standingOf({ companyRole, ...(relation === undefined ? {} : { taskRelation: relation }), scriptToken: null }), row).allowed;
}

/** Whether the person passes the row by their task relation ALONE: with it they pass, and without it (their company role by itself) they do not. A company owner or admin who passes by their role is not one. */
export function relationMay(companyRole: unknown, row: CapabilityId, relation: StandingTaskRelation): boolean {
  return taskMay(companyRole, row, relation) && !taskMay(companyRole, row, undefined);
}

/**
 * The engine's word for a person's role in a project: `maintainer` for a company owner or admin and for the project's administrator (the rows of `project.manage`), `contributor` for a working member (the row of
 * `project.wiki.correct`), nothing otherwise. With no company role to hand (`undefined`) the grant alone decides, as `grantMay` does. The one place the stored grant words and the engine's words meet.
 */
export function engineProjectRole(companyRole: unknown, grant: unknown): "maintainer" | "contributor" | undefined {
  const project = { role: grant };
  if (grantMay(companyRole, "project.manage", project)) return "maintainer";
  return grantMay(companyRole, "project.wiki.correct", project) ? "contributor" : undefined;
}

/** Whether a stored project grant makes its holder the project's administrator (a grant read alone, as the legacy Rovara-admin checks and the checklist's display flag read it). */
export function holdsAdministratorGrant(grant: unknown): boolean {
  return grantMay(undefined, "project.manage", { role: grant });
}

/**
 * Whether a key's creator may still use a project, read at every use of the key: a company owner or admin always (no grant is read), anyone else by their live project grant (`readGrant`). The company part is the row
 * `keys.create`, the one place the KEYS lane widens (to the project's administrator, together with the rule that a key shrinks when its creator does).
 */
export async function creatorMayUseProject(creatorRole: unknown, readGrant: () => Promise<boolean>): Promise<boolean> {
  return roleMay(creatorRole, "keys.create") || await readGrant();
}
