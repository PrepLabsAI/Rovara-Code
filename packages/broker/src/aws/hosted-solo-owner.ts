// Owner 2026-12-05: the hosted install's answer to "is the person pressing Merge the only person in the company, an owner?" (core/merge/solo-owner.ts). Read live on every question, never from a token or from the task:
//   - the presser must be a live owner of THIS company (membership's own row, `membershipOf`);
//   - every member row of the company is listed (the sign-in table's member list, 20 pages of 100 at most): a list that cannot be read, or is longer, is "no" (fail closed: the lock stays);
//   - a row the list shows as removed is asked again live, and counts as a member when the live membership still holds it (the list is a mirror; the membership row is the truth);
//   - any other live member row, of ANY role (a role Rovara does not know included: fail closed), means the company is not a company of one. A pending invite is no member row.
// A question about another company is "no", and never reads that company's people.
import type { OrgId, OrgRole } from "@agentx/contracts";
import { onlyOwnerAmong, type CompanyPerson, type SoloOwnerReader } from "../core/merge/solo-owner.js";

const PAGE = 100;
const PAGES_MAX = 20;

/** The company's member list as the sign-in store gives it, page by page. */
export interface MemberPages {
  listMembers(companyId: string, cursor?: string, limit?: number): Promise<{ members: Array<{ companyId: string; personId: string; role: string; revokedAt?: string | undefined }>; more: boolean; cursor?: string }>;
}

export function hostedSoloOwner(input: { company: OrgId; store: MemberPages; membershipOf: (personId: string) => Promise<{ companyId: OrgId; role: OrgRole } | undefined> }): SoloOwnerReader {
  const { company, store, membershipOf } = input;
  /** Every member row of the company; `complete: false` when the list is longer than the cap. A row of another company throws (the list is wrong, not short). */
  async function peopleOf(): Promise<{ complete: boolean; members: CompanyPerson[] }> {
    const members: CompanyPerson[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < PAGES_MAX; page += 1) {
      const answer = await store.listMembers(company, cursor, PAGE);
      for (const member of answer.members) {
        if (member.companyId !== company) throw new Error("a member row of another company");
        members.push({ personId: member.personId, role: member.role, ...(member.revokedAt === undefined ? {} : { revokedAt: member.revokedAt }) });
      }
      if (!answer.more) return { complete: true, members };
      cursor = answer.cursor;
    }
    return { complete: false, members };
  }
  /** A row the list shows as removed, read against the live membership: still a member there means it counts. */
  async function liveRow(row: CompanyPerson): Promise<CompanyPerson> {
    if (row.revokedAt === undefined) return row;
    const live = await membershipOf(row.personId);
    return live !== undefined && live.companyId === company ? { personId: row.personId, role: live.role } : row;
  }
  return {
    async isSoleOwner(orgId, personId) {
      if (orgId !== company) return false;
      const live = await membershipOf(personId);
      if (live === undefined || live.companyId !== company || live.role !== "owner") return false;
      const found = await peopleOf();
      if (!found.complete) return false;
      const members: CompanyPerson[] = [];
      for (const row of found.members) members.push(await liveRow(row));
      return onlyOwnerAmong({ complete: true, members }, personId);
    },
  };
}
