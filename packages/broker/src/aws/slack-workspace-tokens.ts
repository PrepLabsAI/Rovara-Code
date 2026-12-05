// Token material never enters an event, stored directory row or diagnostic.
import { OrgIdSchema, SlackWorkspaceScopeSchema, type SlackWorkspaceScope } from "@agentx/contracts";
import { SlackWorkspaceRefused, slackWorkspaceTeam, type SlackWorkspaceBindings } from "./slack-workspace-binding.js";
import { namedCompany } from "./company-layout.js";
import { grantedScopesOf } from "./slack-install-identity.js";
import { failureFields } from "./failure-fields.js";

export interface SlackWorkspaceTokens {
  tokenForEvent(teamId: string): Promise<{ companyId: string; token: string } | undefined>;
  tokenForCompany(companyId: string, teamId: string): Promise<string | undefined>;
  /** L2-2 PR 18c: drop this process's cached token for the team (the verified removal event, #836); the next call reads the binding and secret again. */
  forget?(teamId: string): void;
  /**
   * Slack's `x-oauth-scopes` header from a Web API answer made with a token this process loaded: when the scopes differ from the last this process wrote, they go to `onScopes`, at
   * most once per install in SCOPES_WRITE_INTERVAL_MS. A token this process did not load, or a header that names no scope, changes nothing. Never throws, never waits.
   */
  observeScopes?(token: string, scopesHeader: string): void;
}
export interface SlackTokenDependencies {
  bindings: Pick<SlackWorkspaceBindings, "requireCompany">;
  environment: string;
  /** undefined means the secret does not exist; a failed read must throw. */
  readSecret(name: string): Promise<string | undefined>;
  /**
   * #1649: the install's own Slack workspace (SLACK_TEAM_ID). `rovara init` keeps its bot token in the install's Slack app secret (agentx/<env>/slack), not in the company's
   * store, so when its company has no token of its own the install's token is read, whatever company the workspace is bound to.
   */
  installTeamId?: string;
  installToken?: () => Promise<string | undefined>;
  now?: () => number;
  /** Writes the scopes Slack's header reported to the install's record (slack-company-install.ts recordObservedScopes); true when it wrote. A throw is a failure to try again after the interval. */
  onScopes?: (workspace: { companyId: string; teamId: string }, scopes: readonly string[]) => Promise<boolean>;
  /** Where a refused or failed scopes write is told (structured: event, company, team, error name; never a token or the scopes header). A failure of the log itself is ignored. */
  log?: (entry: Record<string, unknown>) => void;
}
/** At most one write of observed scopes per install in this time. */
export const SCOPES_WRITE_INTERVAL_MS = 600_000;
const validToken = (value: unknown): value is string => typeof value === "string" && value.length <= 4096 && /^xoxb-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(value);

export function createSlackWorkspaceTokens(deps: SlackTokenDependencies): SlackWorkspaceTokens {
  const now = deps.now ?? Date.now;
  const cache = new Map<string, { token: string; expires: number }>();
  /** Which install each cached token belongs to, for the scopes header; it holds exactly the tokens in `cache`. */
  const owners = new Map<string, { companyId: string; teamId: string }>();
  const lastTried = new Map<string, number>();
  const lastWritten = new Map<string, string>();
  const evict = (key: string): void => {
    const held = cache.get(key);
    if (held !== undefined) owners.delete(held.token);
    cache.delete(key);
  };
  const load = async (team: string, askingCompany?: string): Promise<{ companyId: string; token: string } | undefined> => {
    const started = now();
    try {
      if (!slackWorkspaceTeam(team) || typeof deps.environment !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(deps.environment)) return undefined;
      const company = await deps.bindings.requireCompany(team);
      if (!OrgIdSchema.safeParse(company).success || (askingCompany !== undefined && askingCompany !== company) || now() - started > 10_000) return undefined;
      // Both path and cache scope come from the binding, never from the caller's company argument.
      const key = `${company}/${team}`;
      const found = cache.get(key);
      if (found !== undefined && found.expires > now()) return { companyId: company, token: found.token };
      if (found !== undefined) evict(key);
      const raw = await deps.readSecret(`agentx/${deps.environment}/slack-workspaces/${company}/${team}`);
      if (now() - started > 10_000) return undefined;
      let token: unknown;
      if (raw === undefined) {
        if (team !== deps.installTeamId) return undefined;
        token = await deps.installToken?.();
      } else {
        if (typeof raw !== "string" || Buffer.byteLength(raw) > 8192) return undefined;
        const value: unknown = JSON.parse(raw);
        if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
        token = (value as { botToken?: unknown }).botToken;
      }
      if (!validToken(token) || now() - started > 10_000) return undefined;
      if (cache.size >= 1000) { const oldest = cache.keys().next().value; if (oldest !== undefined) evict(oldest); }
      cache.set(key, { token, expires: now() + 300_000 });
      owners.set(token, { companyId: company, teamId: team });
      return { companyId: company, token };
    } catch { return undefined; }
  };
  return {
    forget(team) {
      if (!slackWorkspaceTeam(team)) return;
      for (const key of [...cache.keys()]) if (key.endsWith(`/${team}`)) evict(key);
    },
    observeScopes(token, scopesHeader) {
      const who = owners.get(token);
      const scopes = deps.onScopes === undefined || who === undefined ? undefined : grantedScopesOf(scopesHeader);
      if (deps.onScopes === undefined || who === undefined || scopes === undefined) return;
      const key = `${who.companyId}/${who.teamId}`;
      const joined = scopes.join(",");
      const tried = lastTried.get(key);
      if (lastWritten.get(key) === joined || (tried !== undefined && now() - tried < SCOPES_WRITE_INTERVAL_MS)) return;
      lastTried.set(key, now());
      const told = (error: unknown): void => {
        try { deps.log?.({ event: "slack.scopes_refresh_failed", companyId: who.companyId, teamId: who.teamId, ...failureFields(error) }); } catch { /* the log never breaks the call */ }
      };
      // Not awaited: the Slack call this rides on never waits for, or fails with, the write. A rejection (or a throw before the promise) is logged and the write is tried again after the interval.
      try { deps.onScopes(who, scopes).then((wrote) => { if (wrote) lastWritten.set(key, joined); }, told); } catch (error) { told(error); }
    },
    tokenForEvent: (team) => load(team),
    async tokenForCompany(company, team) {
      if (!OrgIdSchema.safeParse(company).success) return undefined;
      return (await load(team, company))?.token;
    },
  };
}

/** A remote adapter selects only the explicitly named workspace; no installation fallback. */
export type SlackWorkspaceDelivery = Pick<SlackWorkspaceBindings, "requireCompany"> & Pick<SlackWorkspaceTokens, "tokenForEvent">;
export async function slackWorkspaceToken(workspaces: SlackWorkspaceDelivery, team: unknown): Promise<string> {
  try {
    if (!slackWorkspaceTeam(team)) throw new Error();
    const company = await workspaces.requireCompany(team);
    const found = await workspaces.tokenForEvent(team);
    if (!OrgIdSchema.safeParse(company).success || found === undefined || found.companyId !== company || !validToken(found.token)) throw new Error();
    return found.token;
  } catch { throw new SlackWorkspaceRefused(); }
}

/** Internal senders carry record-derived scope; never derive a company from a raw channel or user. */
export type SlackCallerWorkspaces = Pick<SlackWorkspaceBindings, "requireCompany"> & Pick<SlackWorkspaceTokens, "tokenForCompany">;
export async function slackCallerToken(workspaces: SlackCallerWorkspaces, scope: unknown): Promise<string> {
  try {
    const parsed = SlackWorkspaceScopeSchema.safeParse(scope);
    if (!parsed.success) throw new Error();
    const { companyId, teamId } = parsed.data;
    if (await workspaces.requireCompany(teamId) !== companyId) throw new Error();
    const token = await workspaces.tokenForCompany(companyId, teamId);
    if (!validToken(token)) throw new Error();
    return token;
  } catch { throw new SlackWorkspaceRefused(); }
}

/** #1650: a record's Slack scope is the company it names. A record that names none, or the built-in placeholder company, has no Slack scope. Invalid stored values never become defaults. */
export function slackRecordScope(record: unknown, teamId: unknown): SlackWorkspaceScope {
  if (record === null || typeof record !== "object" || Array.isArray(record)) throw new SlackWorkspaceRefused();
  const row = record as { companyId?: unknown; orgId?: unknown };
  const company = namedCompany(typeof (row.companyId ?? row.orgId) === "string" ? String(row.companyId ?? row.orgId) : undefined);
  const parsed = SlackWorkspaceScopeSchema.safeParse({ companyId: company, teamId });
  if (company === undefined || !parsed.success || (row.orgId !== undefined && row.orgId !== company) || (row.companyId !== undefined && row.companyId !== company)) throw new SlackWorkspaceRefused();
  return parsed.data;
}

/** Scope carried by Slack adapter callers, exported at the token adapter boundary. */
export type { SlackWorkspaceScope } from "@agentx/contracts";
