// The one question every entry point asks: "who is this account?" (identity-linking design, section 5.2; build PR C1.)
//
// A request arrives from a tool (a Slack message or press, a Linear ticket or follow-up, a GitHub approval or merge, a generic chat adapter) carrying an account of that tool. `resolveConnectedIdentity` answers
// exactly one of five things, the same way for every tool and every entry point:
//   - `linked`        the account is a live member of the company: run the request as that person.
//   - `needs_confirm` it could be a member and is not proved (today: nobody linked it, or the person it was linked to is gone): the entry point's own refusal words still apply.
//   - `not_member`    the tool says who they are and no such person is in the company. RESERVED: nothing in C1 can tell (no email is read yet), so C1 never answers it; callers treat it as `needs_confirm`.
//   - `outsider`      the account belongs to another workspace than the company's own: nothing is looked up, nothing is said but the fixed outsider words.
//   - `unavailable`   a read failed (a throttle, a dropped socket). Never "refused": the caller retries or fails the request, and never tells the person they are not allowed.
//
// C1 changes NO behaviour. The readers below read today's three stores (the chat channel link, the generic account link of Linear, GitHub's own account link) exactly as their callers did before, and answer in
// the one shape. A tool's reader that lives outside core (Slack's, which needs the workspace binding and the sign-in membership) is handed in by the host; this file never reaches for it.
import { OrgIdSchema, type ActorRef, type DocumentStore, type ExternalAccountRef, type OrgId, type Principal } from "@agentx/contracts";
import { linkedPerson } from "../channel/links.js";
import { accountLinkOf, isLinkKeyPart } from "./account-links.js";
import type { GithubLinkReader } from "./github-links.js";

export type IdentityTool = "slack" | "linear" | "github" | "chat";

/** How a link was made. C1 reads the two ways that exist today; the design's `email`, `installer` and `confirm` arrive with the PRs that write them. */
export type IdentityVia = "link" | "signin";

export type ConnectedIdentity =
  | { answer: "linked"; companyId: string; personId: string; via: IdentityVia; /** The person as the company's identity point names them now, where the reader read them (Linear, GitHub). */ principal?: Principal; /** When the account was linked, where the store keeps it (Linear). */ linkedAt?: string }
  | { answer: "needs_confirm"; companyId: string }
  | { answer: "not_member"; companyId: string }
  | { answer: "outsider"; companyId: string }
  /** `companyId`: the company the read was for, where the reader had resolved it before the read failed (Slack's). */
  | { answer: "unavailable"; cause: unknown; companyId?: string };

/** The answers that name a company and a verdict: everything but a failed read. */
export type AnsweredIdentity = Exclude<ConnectedIdentity, { answer: "unavailable" }>;

export type IdentityQuery =
  /** A Slack account in a workspace. `accountWorkspace` is the person's OWN workspace where the caller has it (an event's `user_team`, a press's `user.team_id`): one that is not `workspace` makes an outsider. */
  | { tool: "slack"; workspace: string; account: string; accountWorkspace?: string }
  /** A tracker account of the company's connected Linear workspace (the adapter stamps `account.tenant`). `actAt`: the time of the act being judged; a link made after it is not consent for it. */
  | { tool: "linear"; company: string; account: ExternalAccountRef; actAt?: string }
  /** A GitHub account by its numeric user id. */
  | { tool: "github"; company: string; account: string }
  /** A chat account of a generic channel adapter, in the company its conversation belongs to. */
  | { tool: "chat"; company: string; actor: ActorRef };

type QueryOf<T extends IdentityTool> = Extract<IdentityQuery, { tool: T }>;
/** One tool's reader of the stores: the query in, the one answer out. A reader throws only a refusal it means as final (Slack's `SlackWorkspaceRefused`); a failed read is `unavailable`. */
export type IdentityReader<T extends IdentityTool> = (query: QueryOf<T>) => Promise<ConnectedIdentity>;
export type IdentityReaders = { [T in IdentityTool]?: IdentityReader<T> };

/** The one resolver. The host hands in the readers of the tools it serves; a tool it does not serve is `unavailable`, never a guess. */
export async function resolveConnectedIdentity(readers: IdentityReaders, query: IdentityQuery): Promise<ConnectedIdentity> {
  const read = readers[query.tool] as ((query: IdentityQuery) => Promise<ConnectedIdentity>) | undefined;
  return read === undefined ? { answer: "unavailable", cause: new Error(`no reader for ${query.tool}`) } : read(query);
}

/** The cause of a failed read, thrown as it was, for an entry point whose retry or failure path already catches a thrown read (every one that did before C1). Anything else is returned unchanged. */
export function answeredOrThrow(identity: ConnectedIdentity): AnsweredIdentity {
  if (identity.answer === "unavailable") throw identity.cause as Error;
  return identity;
}

/** A failed read, as the one answer. */
const unavailable = (cause: unknown): ConnectedIdentity => ({ answer: "unavailable", cause });

// ---- chat (a generic channel adapter's own link rows)

export interface ChatIdentityDeps {
  store: DocumentStore;
  now: () => number;
  /** A host's own rule for who a chat account is (its link rows or sign-in); absent: the owner-made link (`linkedPerson`). */
  personOf?: ((companyId: OrgId, actor: ActorRef) => Promise<string | undefined>) | undefined;
}

/** `linked` when the adapter's account is linked to a person, else `needs_confirm`. Whether that person is still served is the caller's own member rule, as before. */
export function chatIdentityReader(deps: ChatIdentityDeps): IdentityReader<"chat"> {
  return async ({ company, actor }) => {
    const orgId = OrgIdSchema.safeParse(company);
    if (!orgId.success) return unavailable(new Error("the company is not valid"));
    try {
      const personId = await (deps.personOf?.(orgId.data, actor) ?? linkedPerson({ store: deps.store, orgId: orgId.data, now: deps.now }, actor));
      return personId === undefined ? { answer: "needs_confirm", companyId: company } : { answer: "linked", companyId: company, personId, via: "link" };
    } catch (error) { return unavailable(error); }
  };
}

// ---- Linear (the generic account-link rows, only for the company's connected workspace)

export interface LinearIdentityDeps {
  store: Pick<DocumentStore, "get">;
  /** The company's Linear connection: only a `connected` one counts, and only for the workspace it names. */
  connections: { connection(companyId: string): Promise<{ status: string; organizationId: string } | undefined> };
  /** The person read live afterwards: a removed member, or one now in another company, is nobody. */
  principalOf: (companyId: OrgId, personId: string) => Promise<Principal | undefined>;
}

/** The provider id Linear accounts carry in the identity port and in the link rows. */
export const LINEAR_IDENTITY_PROVIDER = "linear";

/**
 * Which member a Linear account is, and when they linked it. The company's CONNECTED workspace now, the link row under the company in THAT workspace, then the person read live. Any other provider, a company that
 * is not connected, or an empty tenant: nobody (`needs_confirm`). A tenant that names ANOTHER workspace: an `outsider`. A link made after `actAt` is not the member's consent for that act (a late link must not start a
 * ticket that was already waiting): nobody for this act.
 */
export function linearIdentityReader(deps: LinearIdentityDeps): IdentityReader<"linear"> {
  return async ({ company, account, actAt }) => {
    const orgId = OrgIdSchema.safeParse(company);
    if (!orgId.success || account.provider !== LINEAR_IDENTITY_PROVIDER) return { answer: "needs_confirm", companyId: company };
    try {
      const connection = await deps.connections.connection(orgId.data);
      if (connection === undefined || connection.status !== "connected" || !isLinkKeyPart(account.tenant)) return { answer: "needs_confirm", companyId: company };
      if (account.tenant !== connection.organizationId) return { answer: "outsider", companyId: company };
      const link = await accountLinkOf(deps.store, orgId.data, { provider: LINEAR_IDENTITY_PROVIDER, tenant: connection.organizationId, accountId: account.accountId });
      if (link === undefined || (actAt !== undefined && Date.parse(link.linkedAt) > Date.parse(actAt))) return { answer: "needs_confirm", companyId: company };
      const principal = await deps.principalOf(orgId.data, link.personId);
      const member = principal !== undefined && principal.companyId === orgId.data && principal.personId === link.personId;
      return member ? { answer: "linked", companyId: company, personId: link.personId, via: "link", principal, linkedAt: link.linkedAt } : { answer: "needs_confirm", companyId: company };
    } catch (error) { return unavailable(error); }
  };
}

// ---- GitHub (the account link rows of core/people/github-links.ts)

export interface GithubIdentityDeps {
  links: Pick<GithubLinkReader, "personOf">;
  principalOf: (companyId: OrgId, personId: string) => Promise<Principal | undefined>;
}

/** Which member a GitHub account (by numeric user id) is: a link row under THIS company, then the person read live in this company. Nobody otherwise. */
export function githubIdentityReader(deps: GithubIdentityDeps): IdentityReader<"github"> {
  return async ({ company, account }) => {
    const orgId = OrgIdSchema.safeParse(company);
    if (!orgId.success) return { answer: "needs_confirm", companyId: company };
    try {
      const personId = await deps.links.personOf(orgId.data, account);
      const principal = personId === undefined ? undefined : await deps.principalOf(orgId.data, personId);
      const member = principal !== undefined && principal.companyId === orgId.data && principal.personId === personId;
      return member ? { answer: "linked", companyId: company, personId: principal.personId, via: "link", principal } : { answer: "needs_confirm", companyId: company };
    } catch (error) { return unavailable(error); }
  };
}

/** The numeric GitHub user id a person linked in this company: the other direction of the same store (a merge asks who a person is on GitHub). A person who left has none. */
export async function connectedGithubAccountOf(deps: Pick<GithubLinkReader, "accountOf"> & Pick<GithubIdentityDeps, "principalOf">, companyId: OrgId, personId: string): Promise<string | undefined> {
  if (await deps.principalOf(companyId, personId) === undefined) return undefined;
  return deps.accountOf(companyId, personId);
}
