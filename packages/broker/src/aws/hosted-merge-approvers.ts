// G1205-242: who could approve a merge on the hosted install, for the merge answer that says it waits for another approver. Read live and company-checked, never from a token or from the task:
//   - the company's member list (the sign-in table's mirror, 10 pages of 100 at most) gives the owners and admins whose role passes the merge row (`task.merge`), live members only;
//   - the project's administrators (the broker's project grants) are added when their live membership is in THIS company (a grant row alone proves nothing);
//   - each person's name is the one the company already shows for them (`displayNameOf`); a person with no name is left out, never shown as an id.
// A list longer than the cap, or one that cannot be read, throws: the merge answer then carries no `approvers` (a short list would be a wrong answer).
import type { OrgId, OrgRole } from "@agentx/contracts";
import { grantMay, roleMay } from "../developer/role-may.js";
import type { MemberPages } from "./hosted-solo-owner.js";

const PAGE = 100;
const PAGES_MAX = 10;

export interface MergeApproverSources {
  company: OrgId;
  store: MemberPages;
  membershipOf: (personId: string) => Promise<{ companyId: OrgId; role: OrgRole } | undefined>;
  /** The ids of the project's administrators (grants), or throws. */
  projectAdmins: (project: string) => Promise<string[]>;
  displayNameOf: (personId: string) => Promise<string | undefined>;
}

export interface MergeApprover { personId: string; name: string; role: string }

export function hostedMergeApprovers(input: MergeApproverSources): (project: string) => Promise<MergeApprover[]> {
  const { company, store, membershipOf, displayNameOf } = input;
  async function companyApprovers(): Promise<Array<{ personId: string; role: string }>> {
    const found: Array<{ personId: string; role: string }> = [];
    let cursor: string | undefined;
    for (let page = 0; page < PAGES_MAX; page += 1) {
      const answer = await store.listMembers(company, cursor, PAGE);
      for (const member of answer.members) {
        if (member.companyId !== company) throw new Error("a member row of another company");
        if (member.revokedAt === undefined && roleMay(member.role, "task.merge")) found.push({ personId: member.personId, role: member.role });
      }
      if (!answer.more) return found;
      cursor = answer.cursor;
    }
    throw new Error("the company's member list is longer than the cap");
  }
  return async (project) => {
    const people = new Map<string, string>();
    for (const member of await companyApprovers()) people.set(member.personId, member.role);
    for (const personId of await input.projectAdmins(project)) {
      if (people.has(personId)) continue;
      const live = await membershipOf(personId);
      if (live !== undefined && live.companyId === company && grantMay(live.role, "task.merge", { name: project, role: "administrator" })) people.set(personId, live.role === "member" ? "project admin" : live.role);
    }
    const named: MergeApprover[] = [];
    for (const [personId, role] of people) {
      const name = (await displayNameOf(personId).catch(() => undefined))?.trim();
      if (name !== undefined && name !== "") named.push({ personId, name, role });
    }
    return named.sort((a, b) => a.name.localeCompare(b.name));
  };
}
