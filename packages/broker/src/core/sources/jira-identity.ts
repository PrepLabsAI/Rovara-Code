// CONNECTORS J2/J5: which Rovara member a Jira account is, for a Jira comment's author. An account is `{provider: "jira", tenant: <the site host>, accountId}` (an id is per tenant), linked to a member by the company's account links (the person
// proved it themselves, or an admin matched it: `core/people/account-links.ts`). It counts only while the company is connected to THAT site, and the person is read live (a removed member, or one now in another company, is nobody). Never an email or a name.
import { OrgIdSchema, type DocumentStore, type Principal } from "@agentx/contracts";
import { accountLinkOf } from "../people/account-links.js";
import type { SourceConnections } from "./connections.js";

export const JIRA_LINK_PROVIDER = "jira";

export function jiraAccountResolver(deps: { store: Pick<DocumentStore, "get">; connections: Pick<SourceConnections, "connection">; principalOf: (companyId: string, personId: string) => Promise<Principal | undefined> }): (companyId: string, account: { provider: string; tenant: string; accountId: string }, options?: { actAt?: string | undefined }) => Promise<Principal | undefined> {
  return async (companyId, account, options = {}) => {
    const company = OrgIdSchema.safeParse(companyId);
    if (!company.success || account.provider !== JIRA_LINK_PROVIDER) return undefined;
    const connection = await deps.connections.connection(company.data, "jira");
    if (connection === undefined || connection.state !== "working" || connection.tenantId !== account.tenant) return undefined;
    let link: Awaited<ReturnType<typeof accountLinkOf>>;
    try { link = await accountLinkOf(deps.store, company.data, account); } catch { return undefined; }
    // A link made after the act is not the member's consent for that act (the rule every source keeps): the ticket waits as unlinked.
    if (link === undefined || (options.actAt !== undefined && Date.parse(link.linkedAt) > Date.parse(options.actAt))) return undefined;
    const person = await deps.principalOf(company.data, link.personId);
    return person !== undefined && person.companyId === company.data ? person : undefined;
  };
}
