// Who a plan above the company's spending limit for one task waits for, on the hosted install: the company's live owners and admins (owner decision 2026-12-11). Read live and company-checked, as `hostedMergeApprovers` reads its approvers,
// never from a token or from the task:
//   - the company's member list (the sign-in table's mirror, 10 pages of 100 at most): a member who is not revoked and whose role is owner or admin;
//   - each person's name is the one the company already shows for them (`displayNameOf`); a person with no name is left out, never shown as an id;
//   - the id a notice is addressed by (`developerIdOf` of the identity's principal) is read for the same person; a person the identity no longer names is left out.
// A list longer than the cap, or one that cannot be read, throws: the view then names no admins and a reminder is not sent (a short list would be a wrong answer). At most `ADMINS_MAX` people (a company with more has the plan in "Needs you").
import type { OrgId, Principal } from "@agentx/contracts";
import { developerIdOf } from "../core/sessions/create.js";
import type { CompanyAdmin } from "../core/task-actions/types.js";
import type { MemberPages } from "./hosted-solo-owner.js";

const PAGE = 100;
const PAGES_MAX = 10;
const ADMINS_MAX = 20;

export interface AdminReaderSources {
  company: OrgId;
  store: MemberPages;
  identity: { getPrincipal(companyId: string, personId: string): Promise<Pick<Principal, "provider" | "personId"> | undefined> };
  displayNameOf: (personId: string) => Promise<string | undefined>;
}

const isLiveAdmin = (member: { revokedAt?: unknown; role: string }): boolean => member.revokedAt === undefined && (member.role === "owner" || member.role === "admin");

/** The ids of the company's live owners and admins, read page by page (a longer list than the cap, or a row of another company, throws: a short list would be a wrong answer). */
async function adminIdsOf(input: AdminReaderSources): Promise<string[]> {
  const { company, store } = input;
  const found: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; ; page += 1) {
    if (page >= PAGES_MAX) throw new Error("the company's member list is longer than the cap");
    const answer = await store.listMembers(company, cursor, PAGE);
    for (const member of answer.members) {
      if (member.companyId !== company) throw new Error("a member row of another company");
      if (isLiveAdmin(member) && !found.includes(member.personId)) found.push(member.personId);
    }
    if (!answer.more) return found;
    cursor = answer.cursor;
  }
}

export function hostedAdminReader(input: AdminReaderSources): () => Promise<CompanyAdmin[]> {
  const { company, identity, displayNameOf } = input;
  return async () => {
    const admins: CompanyAdmin[] = [];
    for (const personId of await adminIdsOf(input)) {
      const [name, principal] = await Promise.all([displayNameOf(personId).catch(() => undefined), identity.getPrincipal(company, personId).catch(() => undefined)]);
      const shown = name?.trim();
      if (shown === undefined || shown === "" || principal === undefined) continue;
      admins.push({ personId, noticeId: developerIdOf(principal), name: shown });
    }
    return admins.sort((a, b) => a.name.localeCompare(b.name)).slice(0, ADMINS_MAX);
  };
}
