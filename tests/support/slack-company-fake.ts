// #1650: every Slack workspace reaches Rovara through its company; there is no Slack path without one. A test that builds a Slack handler by hand passes these fakes as the
// handler's company dependencies (`workspaces`, `companies`): each team named here is bound to its company with a bot token, each Slack user named is a member of that company
// (through their native Slack identity, developerIdForSlackUser), and the company holds the projects named (any project, by default).
import { developerIdForSlackUser } from "../../packages/broker/src/aws/admin-actions.js";
import type { CompanyMembershipReader } from "../../packages/broker/src/aws/company-check.js";
import type { SlackWorkspaceAccess } from "../../packages/broker/src/aws/slack-person.js";
import { SlackWorkspaceRefused } from "../../packages/broker/src/aws/slack-workspace-binding.js";
import { MemoryDocumentStore } from "../../packages/broker/src/ports/memory-document-store.js";
import { TEST_COMPANY } from "./slack-broker.js";

export { TEST_COMPANY };

export interface SlackCompanyFakeOptions {
  /** Team id to its company; a team not listed is bound to no company (refused). A plain list binds each team to `company`. */
  teams: Record<string, string> | readonly string[];
  /** The company for a plain list of teams (default TEST_COMPANY). */
  company?: string;
  /** Slack user ids that are members of their team's company (or of `company`). Default: every user is (`"all"`). */
  members?: readonly string[] | "all";
  /** The projects the company holds; default every project. */
  projects?: readonly string[];
  /** The bot token each team's company has (default `xoxb-test-<team>`). */
  token?: (teamId: string) => string;
  store?: MemoryDocumentStore;
  linkUrl?: (code: string) => string;
}

export interface SlackCompanyFake {
  workspaces: SlackWorkspaceAccess & { tokenForCompany(companyId: string, teamId: string): Promise<string> };
  companies: CompanyMembershipReader;
  store: MemoryDocumentStore;
  /** The company a team is bound to, as the fake answers it. */
  companyOf(teamId: string): string | undefined;
}

export function slackCompanyFake(options: SlackCompanyFakeOptions): SlackCompanyFake {
  const company = options.company ?? TEST_COMPANY;
  const teams = new Map<string, string>(Array.isArray(options.teams) ? options.teams.map((team) => [team, company] as const) : Object.entries(options.teams));
  const token = options.token ?? ((team: string) => `xoxb-test-${team}`);
  const store = options.store ?? new MemoryDocumentStore();
  const memberIds = options.members === undefined || options.members === "all" ? undefined : new Set(options.members.map((user) => developerIdForSlackUser(user)));
  const requireCompany = async (teamId: string): Promise<string> => {
    const bound = teams.get(teamId);
    if (bound === undefined) throw new SlackWorkspaceRefused();
    return bound;
  };
  const workspaces = {
    store,
    requireCompany,
    async tokenForEvent(teamId: unknown) {
      if (typeof teamId !== "string") throw new SlackWorkspaceRefused();
      return { companyId: await requireCompany(teamId), token: token(teamId) };
    },
    async tokenForCompany(companyId: string, teamId: string) {
      if (teams.get(teamId) !== companyId) throw new SlackWorkspaceRefused();
      return token(teamId);
    },
    async getProject(name: string, companyId: string) {
      if (![...teams.values()].includes(companyId)) return undefined;
      return options.projects === undefined || options.projects.includes(name) ? { companyId } : undefined;
    },
    linkUrl: options.linkUrl ?? ((code: string) => `https://example.test/review/link/${code}`),
  } as SlackCompanyFake["workspaces"];
  // A native Slack identity (developerIdForSlackUser) is a member of the company its team is bound to; the fake does not know the team, so a member belongs to every listed company
  // only when there is one: with several, the first listed team's company.
  const firstCompany = teams.values().next().value;
  const companies: CompanyMembershipReader = {
    async companyOf(personId: string) {
      if (memberIds !== undefined && !memberIds.has(personId)) return undefined;
      return firstCompany;
    },
  };
  return { workspaces, companies, store, companyOf: (teamId) => teams.get(teamId) };
}
